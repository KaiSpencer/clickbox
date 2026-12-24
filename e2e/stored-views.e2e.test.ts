import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { clickbox, clickboxJson } from "./fixtures.ts";
import { type Match, proxy } from "./proxy.ts";
import {
  connect,
  createUsers,
  emptyProject,
  role,
  serverTests,
} from "./server.ts";

// Materialized views without a TO table. ClickHouse keeps their rows in a table
// with a hidden name, and drops that table with the view. Clickbox adopts such a
// view and must never do anything that loses its rows, except for a DROP VIEW that
// somebody approved.

const table =
  "CREATE TABLE t (id UInt32, c String, n UInt8) ENGINE = MergeTree ORDER BY id";
const view =
  "CREATE MATERIALIZED VIEW counts ENGINE = SummingMergeTree ORDER BY c AS SELECT c, sum(n) AS total FROM t GROUP BY c";
// A name of the hidden table, in any form.
const hiddenName = /inner_id|\.inner/;

// It must show no column and no query.
const mismatch =
  /^(\{"error":")?counts: The columns of this materialized view differ from those of its internal table\. Compare and repair them on the target, then try again: https:\S+-different-columns/;
// The queries in the steps of that section.
const documented = Effect.promise(async () => {
  const docs = await readFile("docs/existing-database.md", "utf8");
  const section = docs.split("### If the view and its internal")[1]!;
  return [...section.matchAll(/```sql\n([^]*?)```/g)].map(([, sql]) => sql!);
});

// A database that Clickbox has not seen, with the given objects.
const existing = Effect.fn("StoredViews.existing")(function* (
  ddl: readonly string[] = [table, view],
) {
  const project = yield* emptyProject;
  for (const directory of [project.migrations, join(project.dir, "schema")])
    yield* project.fs.remove(directory, { recursive: true, force: true });
  for (const sql of ddl) yield* project.command(sql);
  const hidden = Effect.map(
    project.rows(
      "SELECT concat('`.inner_id.', toString(uuid), '`') AS hidden FROM system.tables WHERE database = currentDatabase() AND name = 'counts'",
    ),
    ([row]) => (row as { hidden: string }).hidden,
  );
  const rows = project.rows("SELECT c, total FROM counts FINAL ORDER BY c");
  // The whole output, also of a command that fails.
  const output = (args: readonly string[]) =>
    clickbox([...args, project.migrations, "--json"], project.url, project.cwd);
  return { ...project, hidden, stored: rows, output };
});
const adopted = Effect.fn("StoredViews.adopted")(function* (
  ddl?: readonly string[],
) {
  const project = yield* existing(ddl);
  yield* project.command("INSERT INTO t VALUES (1, 'a', 1), (2, 'a', 2)");
  yield* project.exec(["migrate", "adopt"]);
  yield* project.exec(["migrate", "adopt", "--apply"]);
  expect(yield* project.stored).toEqual([{ c: "a", total: 3 }]);
  return project;
});

const dropping = Effect.fn("StoredViews.dropping")(function* (
  ddl?: readonly string[],
) {
  const project = yield* adopted(ddl);
  yield* project.fs.remove(join(project.dir, "schema/counts.sql"));
  yield* project.exec(
    "migrate generate drop --drop-view counts --allow-destructive".split(" "),
  );
  const views = Effect.map(
    project.rows(
      "SELECT count() AS n FROM system.tables WHERE database = currentDatabase() AND (name = 'counts' OR startsWith(name, '.inner_id.'))",
    ),
    ([row]) => Number((row as { n: unknown }).n),
  );
  const plan = Effect.map(
    project.exec(["migrate", "plan"]),
    ({ confirmation, statements }) => ({
      confirmation: confirmation as string,
      warning: (statements as { warning: string }[])[0]!.warning,
    }),
  );
  const apply = (token: string, failure?: RegExp, url = project.url) =>
    clickboxJson(
      ["migrate", "apply", project.migrations, "--confirm", token],
      url,
      failure,
      project.cwd,
    );
  return { ...project, views, plan, apply };
});
// Runs something after the plan was checked and before the statement is sent.
const between = Effect.fn("StoredViews.between")(function* <A, E, R, B, F, Q>(
  url: string,
  change: Effect.Effect<A, E, R>,
  apply: (url: string) => Effect.Effect<B, F, Q>,
  match: Match = /^INSERT INTO [^]*"started"/,
) {
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const server = yield* proxy(url, {
    rules: [
      {
        match,
        fault: {
          holdRequest: () => {
            arrived.resolve();
            return release.promise;
          },
        },
        once: true,
      },
    ],
  });
  yield* Effect.all(
    [
      apply(server.url),
      Effect.promise(() => arrived.promise).pipe(
        Effect.andThen(change),
        Effect.ensuring(Effect.sync(() => release.resolve())),
      ),
    ],
    { concurrency: 2 },
  );
  return server;
});
const gone = "counts and its internal table are already gone on this server";

serverTests("Materialized views that keep their own rows", (it) => {
  it.effect("no command that repairs drift loses the rows", () =>
    Effect.gen(function* () {
      const project = yield* adopted();
      const hidden = yield* project.hidden;
      yield* project.exec(["migrate", "generate", "same", "--preview"]);
      for (const [change, undo] of [
        [
          `ALTER TABLE ${hidden} MODIFY SETTING merge_with_ttl_timeout = 7200`,
          `ALTER TABLE ${hidden} RESET SETTING merge_with_ttl_timeout`,
        ],
        [
          `ALTER TABLE ${hidden} MODIFY TTL toDate('2026-01-01') + toIntervalYear(90 + total * 0)`,
          `ALTER TABLE ${hidden} REMOVE TTL`,
        ],
        [
          "ALTER TABLE counts MODIFY QUERY SELECT c, sum(n) + 1 AS total FROM t GROUP BY c",
          "ALTER TABLE counts MODIFY QUERY SELECT c, sum(n) AS total FROM t GROUP BY c",
        ],
      ] as const) {
        yield* project.command(change);
        const diff = yield* project.output(["schema", "diff"]);
        expect(diff.stdout).toContain('"counts"');
        expect(diff.stdout).not.toMatch(hiddenName);
        for (const args of [
          ["schema", "restore", "--allow-destructive", "--preserve-history"],
          ["schema", "push", "--allow-destructive", "--preserve-history"],
          ["schema", "accept", "--allow-destructive", "--preserve-history"],
          ["migrate", "plan"],
        ]) {
          const { exitCode, stdout } = yield* project.output(args);
          expect({ args, exitCode, stdout }).toMatchObject({
            args,
            exitCode: 1,
            stdout: expect.stringContaining("counts"),
          });
          expect(stdout).not.toMatch(hiddenName);
        }
        expect(yield* project.stored).toEqual([{ c: "a", total: 3 }]);
        yield* project.command(undo);
        expect(yield* project.exec(["schema", "diff"])).toEqual({
          changes: [],
        });
      }
    }),
  );

  it.effect("writing a default of the server down is no drift", () =>
    Effect.gen(function* () {
      const project = yield* adopted();
      const hidden = yield* project.hidden;
      yield* project.command(
        `ALTER TABLE ${hidden} MODIFY SETTING index_granularity = 8192`,
      );
      expect(yield* project.exec(["schema", "diff"])).toEqual({ changes: [] });
    }),
  );

  it.effect("refuses statements and edits that change or drop it", () =>
    Effect.gen(function* () {
      const project = yield* adopted();
      const file = join(project.dir, "schema/counts.sql");
      const saved = yield* project.fs.readFileString(file);
      expect(saved).not.toMatch(hiddenName);
      const generate = (failure: RegExp) =>
        project.exec(
          ["migrate", "generate", "next", "--allow-destructive"],
          failure,
        );
      yield* project.fs.writeFileString(
        file,
        saved.replace("ORDER BY c", "ORDER BY (c, total)"),
      );
      yield* generate(/counts: .*keeps its own rows.*Undo the change/);
      yield* project.fs.remove(file);
      yield* generate(/counts: .*keeps its own rows.*Restore its definition/);
      yield* project.fs.writeFileString(file, saved);
      yield* project.file(
        "schema/more.sql",
        "CREATE MATERIALIZED VIEW more (id UInt32) ENGINE = MergeTree ORDER BY id AS SELECT id FROM t;",
      );
      yield* generate(/more.*TO/);
      yield* project.fs.remove(join(project.dir, "schema/more.sql"));
      yield* project.exec(
        "backfill create job --view counts --from 0 --to 10".split(" "),
        /counts: This view keeps its own rows/,
      );
      for (const sql of [
        "DROP TABLE counts",
        "RENAME TABLE counts TO other",
        "ALTER TABLE counts MODIFY QUERY SELECT c, sum(n) AS total FROM t GROUP BY c",
        "ALTER TABLE counts ADD COLUMN x UInt8",
        "CREATE OR REPLACE VIEW counts AS SELECT 1 AS c",
        "CREATE MATERIALIZED VIEW more (id UInt32) ENGINE = MergeTree ORDER BY id AS SELECT id FROM t",
      ]) {
        const name = yield* project.addMigration("refused", sql);
        for (const command of ["check", "plan", "apply"]) {
          const { exitCode, stdout } = yield* project.output([
            "migrate",
            command,
          ]);
          expect({ sql, command, exitCode, stdout }).toMatchObject({
            exitCode: 1,
            stdout: expect.stringMatching(/counts|more|TO table/),
          });
        }
        yield* project.fs.remove(join(project.migrations, name), {
          recursive: true,
        });
      }
      expect(yield* project.stored).toEqual([{ c: "a", total: 3 }]);
      yield* project.command("INSERT INTO t VALUES (3, 'b', 5)");
      expect(yield* project.stored).toEqual([
        { c: "a", total: 3 },
        { c: "b", total: 5 },
      ]);
    }),
  );

  // Someone can change the hidden table. The view does not follow until its
  // query is set again, as the docs explain.
  const other = (hidden: string) => ({
    "a new column": `ALTER TABLE ${hidden} ADD COLUMN extra UInt8`,
    "a new column in between": `ALTER TABLE ${hidden} ADD COLUMN extra UInt8 AFTER c`,
    "a column with another type": `ALTER TABLE ${hidden} MODIFY COLUMN total Float64`,
    "a column in another place": `ALTER TABLE ${hidden} MODIFY COLUMN total UInt64 FIRST`,
  });
  for (const name of Object.keys(other("")) as (keyof ReturnType<
    typeof other
  >)[])
    it.effect(`names ${name} of the hidden table, and the fix works`, () =>
      Effect.gen(function* () {
        const project = yield* existing();
        yield* project.command("INSERT INTO t VALUES (1, 'a', 1)");
        const hidden = yield* project.hidden;
        yield* project.command(other(hidden)[name]);
        const { exitCode, stdout } = yield* project.output([
          "migrate",
          "adopt",
        ]);
        expect({ exitCode, stdout }).toMatchObject({ exitCode: 1 });
        const { error } = JSON.parse(stdout) as { error: string };
        expect(error).toMatch(mismatch);
        const [compare, query] = yield* documented;
        const columns = (yield* project.rows(compare!)) as {
          in_view: number;
          name: string;
          type: string;
        }[];
        const [inView, inTable] = [1, 0].map((view) =>
          columns
            .filter((c) => Number(c.in_view) === view)
            .map((c) => c.name + " " + c.type),
        );
        expect(inView).toEqual(["c String", "total UInt64"]);
        expect(inTable).not.toEqual(inView);
        const [current] = yield* project.rows(query!);
        const { as_select } = current as { as_select: string };
        const parts = project.rows(
          `SELECT name, toString(modification_time) AS at FROM system.parts WHERE database = currentDatabase() AND active AND concat('\`', table, '\`') = '${hidden}'`,
        );
        const before = yield* parts;
        expect(before).toHaveLength(1);
        yield* project.command(`ALTER TABLE counts MODIFY QUERY ${as_select}`);
        expect(yield* parts).toEqual(before);
        yield* project.exec(["migrate", "adopt"]);
        yield* project.exec(["migrate", "adopt", "--apply"]);
        yield* project.command("INSERT INTO t VALUES (2, 'b', 2)");
        const read = (yield* project.stored) as { c: string; total: unknown }[];
        expect(read.map((r) => [r.c, Number(r.total)])).toEqual([
          ["a", 1],
          ["b", 2],
        ]);
        expect(yield* project.exec(["schema", "diff"])).toEqual({
          changes: [],
        });
      }),
    );
  it.effect("finds a view with other columns than its table", () =>
    Effect.gen(function* () {
      const project = yield* adopted();
      const hidden = yield* project.hidden;
      const query =
        "ALTER TABLE counts MODIFY QUERY SELECT c, sum(n) AS total FROM t GROUP BY c";
      // Afterwards the table is as adopted, and only the view is not.
      for (const sql of [
        `ALTER TABLE ${hidden} MODIFY COLUMN total Float64`,
        query,
        `ALTER TABLE ${hidden} MODIFY COLUMN total UInt64`,
      ])
        yield* project.command(sql);
      for (const command of [
        ["schema", "diff"],
        ["migrate", "plan"],
      ])
        yield* project.exec(command, mismatch);
      yield* project.command(query);
      expect(yield* project.exec(["schema", "diff"])).toEqual({ changes: [] });
    }),
  );
  it.effect("takes no other table for the one with the rows", () =>
    Effect.gen(function* () {
      const project = yield* existing();
      const hidden = yield* project.hidden;
      yield* project.command(`CREATE TABLE \`.inner.counts\` AS ${hidden}`);
      expect((yield* project.exec(["migrate", "adopt"])).skipped).toEqual([
        ".inner.counts",
      ]);
      yield* project.exec(["migrate", "adopt", "--apply"]);
      yield* project.command(
        `ALTER TABLE ${hidden} MODIFY SETTING merge_with_ttl_timeout = 7200`,
      );
      const { exitCode, stdout } = yield* project.output(["schema", "diff"]);
      expect(exitCode).toBe(1);
      expect(stdout).toContain("merge_with_ttl_timeout = 7200");
    }),
  );
  it.effect("refuses a name that it does not support first", () =>
    Effect.gen(function* () {
      const project = yield* existing([
        table,
        view.replace("counts", "`daily-counts`"),
      ]);
      const [row] = yield* project.rows(
        "SELECT concat('`', name, '`') AS hidden FROM system.tables WHERE database = currentDatabase() AND startsWith(name, '.inner_id.')",
      );
      yield* project.command(
        `ALTER TABLE ${(row as { hidden: string }).hidden} ADD COLUMN extra UInt8`,
      );
      const { stdout } = yield* project.output(["migrate", "adopt"]);
      expect(stdout).toContain("daily-counts (MaterializedView): Unsupported");
      expect(stdout).not.toContain("internal table");
    }),
  );
  it.effect("shows no part of the query", () =>
    Effect.gen(function* () {
      const unsupported =
        "CREATE MATERIALIZED VIEW counts ENGINE = MergeTree ORDER BY c AS SELECT c FROM t WHERE c NOT IN (SELECT * FROM values('x String', 'sentinel'))";
      const project = yield* existing([table, unsupported]);
      const hidden = yield* project.hidden;
      yield* project.command(`ALTER TABLE ${hidden} ADD COLUMN extra UInt8`);
      const { exitCode, stdout } = yield* project.output(["migrate", "adopt"]);
      expect(exitCode).toBe(1);
      expect(stdout).toMatch(/counts: The columns of this/);
      expect(stdout).not.toContain("sentinel");
      // ClickHouse names the second column after its expression.
      const named = yield* existing([
        table,
        "CREATE MATERIALIZED VIEW counts ENGINE = MergeTree ORDER BY c AS SELECT c, if(sleep(0), c, 'sentinel') FROM t",
      ]);
      const plain = yield* named.output(["migrate", "adopt"]);
      expect(plain.stdout).toMatch(/counts: .*sleep/);
      expect(plain.stdout).not.toContain("sentinel");
      yield* named.command(
        `ALTER TABLE ${yield* named.hidden} ADD COLUMN extra UInt8`,
      );
      const differs = yield* named.output(["migrate", "adopt"]);
      expect(differs.stdout).toMatch(mismatch);
      expect(differs.stdout).not.toContain("sentinel");
      // Also if it takes the place of the one in the baseline.
      const other = yield* existing();
      yield* other.exec(["migrate", "adopt"]);
      yield* other.command("DROP VIEW counts");
      yield* other.command(unsupported);
      const applied = yield* other.output(["migrate", "adopt", "--apply"]);
      expect(applied.exitCode).toBe(1);
      expect(applied.stdout).toContain("with another definition");
      expect(applied.stdout).not.toContain("sentinel");
    }),
  );
  it.effect("has no fix for a column that is gone, as the docs say", () =>
    Effect.gen(function* () {
      const project = yield* existing();
      const hidden = yield* project.hidden;
      yield* project.command(`ALTER TABLE ${hidden} DROP COLUMN total`);
      const { error } = yield* Effect.map(
        project.output(["migrate", "adopt"]),
        ({ stdout }) => JSON.parse(stdout) as { error: string },
      );
      expect(error).toMatch(mismatch);
      const [, read] = yield* documented;
      const [current] = yield* project.rows(read!);
      yield* Effect.flip(
        project.command(
          `ALTER TABLE counts MODIFY QUERY ${(current as { as_select: string }).as_select}`,
        ),
      );
    }),
  );

  it.effect("names what it cannot adopt", () =>
    Effect.gen(function* () {
      for (const [ddl, reason] of [
        [
          "CREATE MATERIALIZED VIEW counts REFRESH EVERY 1 YEAR ENGINE = MergeTree ORDER BY c EMPTY AS SELECT c FROM t",
          /counts: .*only without REFRESH/,
        ],
        [
          "CREATE MATERIALIZED VIEW counts ENGINE = Log AS SELECT c FROM t",
          /counts: /,
        ],
      ] as const) {
        const project = yield* existing([table, ddl]);
        yield* project.exec(["migrate", "adopt"], reason);
        // The other objects can still be adopted.
        expect(
          (yield* project.exec(["migrate", "adopt", "--table", "t"])).objects,
        ).toEqual(["t"]);
      }
      const chained = yield* existing([
        table,
        view,
        "CREATE TABLE u (c String) ENGINE = MergeTree ORDER BY c",
        "CREATE MATERIALIZED VIEW last TO u AS SELECT c FROM counts",
      ]);
      yield* chained.exec(
        ["migrate", "adopt"],
        /last: .*last reads counts, .*never runs a view for the rows of counts/,
      );
      // Also if the reader comes first by name.
      const first = yield* existing([
        table,
        view,
        "CREATE MATERIALIZED VIEW after ENGINE = MergeTree ORDER BY c AS SELECT c FROM counts",
      ]);
      yield* first.exec(
        ["migrate", "adopt"],
        /after: .*after reads counts, .*never runs a view for the rows of counts/,
      );
      // Clickbox could not drop this one later.
      const broken = yield* existing([
        "CREATE TABLE t (id UInt32, e UInt32 EPHEMERAL) ENGINE = MergeTree ORDER BY id",
        "CREATE MATERIALIZED VIEW counts ENGINE = MergeTree ORDER BY id AS SELECT e AS id FROM t",
      ]);
      yield* broken.exec(
        ["migrate", "adopt"],
        /counts: A view cannot read t\.e, .*Correct the view first/,
      );
    }),
  );

  it.effect("reports a hidden table that belongs to no view", () =>
    Effect.gen(function* () {
      const project = yield* existing();
      const left = ".inner_id." + crypto.randomUUID();
      yield* project.command(
        `CREATE TABLE \`${left}\` (id UInt32) ENGINE = MergeTree ORDER BY id`,
      );
      const result = yield* project.exec(["migrate", "adopt"]);
      expect(result.objects).toEqual(["t", "counts"]);
      expect(result.skipped).toEqual([left]);
      yield* project.exec(["migrate", "adopt", "--apply"]);
      expect(yield* project.exec(["schema", "diff"])).toEqual({ changes: [] });
      expect(
        yield* project.fs.readFileString(
          join(project.migrations, result.baseline),
        ),
      ).not.toMatch(hiddenName);
    }),
  );

  it.effect("is no external contract, and its hidden table is neither", () =>
    Effect.gen(function* () {
      const project = yield* adopted([
        table,
        view,
        "CREATE MATERIALIZED VIEW other ENGINE = MergeTree ORDER BY c AS SELECT c FROM t",
      ]);
      const hidden = (yield* project.hidden).replaceAll("`", "");
      for (const name of ["counts", "other", hidden])
        yield* project.exec(
          ["schema", "pull", "--external", "--table", name],
          /Select an unmanaged source table|Unsupported or incomplete/,
        );
    }),
  );

  it.effect("stops when the table with the rows is gone", () =>
    Effect.gen(function* () {
      const project = yield* adopted();
      yield* project.command(
        `RENAME TABLE ${yield* project.hidden} TO elsewhere`,
      );
      yield* project.exec(
        ["schema", "diff"],
        /counts: Cannot see the table that holds the rows of counts/,
      );
      yield* project.exec(
        ["schema", "restore", "--allow-destructive"],
        /Cannot see the table that holds the rows/,
      );
    }),
  );
  it.effect("stops when another table took the place of its own", () =>
    Effect.gen(function* () {
      const replaced =
        /counts: Something replaced the internal table of this materialized view/;
      const project = yield* adopted();
      const hidden = yield* project.hidden;
      yield* project.command(`CREATE TABLE other AS ${hidden}`);
      yield* project.command(`EXCHANGE TABLES ${hidden} AND other`);
      for (const action of ["diff", "accept", "restore"])
        yield* project.exec(["schema", action], replaced);
      // The way back in the docs, also after someone dropped the original.
      const [row] = yield* project.rows(
        "SHOW CREATE TABLE counts SETTINGS show_table_uuid_in_table_create_query_if_not_nil = 1",
      );
      const uuid = /TO INNER UUID '([^']+)'/.exec(
        String(Object.values(row as object)[0]),
      )![1];
      yield* project.command("DROP TABLE other");
      expect(
        yield* project.rows(
          `SELECT table FROM system.dropped_tables WHERE uuid = '${uuid}'`,
        ),
      ).toEqual([{ table: "other" }]);
      yield* project.command(
        `UNDROP TABLE ${project.database}.other UUID '${uuid}'`,
      );
      yield* project.command("DETACH TABLE other PERMANENTLY");
      expect(
        yield* project.rows(
          "SELECT database, table, uuid FROM system.detached_tables",
        ),
      ).toContainEqual({ database: project.database, table: "other", uuid });
      yield* project.command("ATTACH TABLE other");
      yield* project.command(`EXCHANGE TABLES ${hidden} AND other`);
      expect(yield* project.exec(["schema", "diff"])).toEqual({ changes: [] });
      expect(yield* project.stored).toEqual([{ c: "a", total: 3 }]);
    }),
  );
  it.effect("does not adopt a view whose own table was replaced", () =>
    Effect.gen(function* () {
      const project = yield* existing();
      const hidden = yield* project.hidden;
      yield* project.command(`CREATE TABLE other AS ${hidden}`);
      yield* project.command(`EXCHANGE TABLES ${hidden} AND other`);
      yield* project.command("DROP TABLE other SYNC");
      yield* project.exec(
        ["migrate", "adopt"],
        /counts: Something replaced the internal table/,
      );
    }),
  );
  it.effect("accepts the identity of the same view created again", () =>
    Effect.gen(function* () {
      const project = yield* adopted();
      const hidden = yield* project.hidden;
      yield* project.command("DROP VIEW counts");
      // The way in the docs to keep the rows.
      const [old] = yield* project.rows(
        "SELECT table, uuid FROM system.dropped_tables WHERE database = currentDatabase() AND table LIKE '.inner_id.%'",
      );
      const { table: name, uuid } = old as { table: string; uuid: string };
      const kept = `\`${project.database}\`.\`${name}\``;
      yield* project.command(`UNDROP TABLE ${kept} UUID '${uuid}'`);
      yield* project.command(view);
      yield* project.command(`INSERT INTO counts SELECT * FROM ${kept}`);
      expect(hidden).toContain(name);
      // The journal still tells which view the table belongs to.
      const docs = yield* project.fs.readFileString(
        "docs/existing-database.md",
      );
      const query = /SELECT recorded_at[^]*?ORDER BY recorded_at/.exec(
        docs,
      )![0];
      const recorded = yield* project.rows(
        query
          .replace("clickbox.migrations", project.journal)
          .replace("<database>", project.database),
      );
      expect(recorded).toMatchObject([
        { view_uuid: name.replace(".inner_id.", "") },
      ]);
      const accept = ["schema", "accept"];
      const { confirmation } = yield* project.exec(accept);
      yield* project.exec([...accept, "--confirm", confirmation]);
      expect(yield* project.exec(["schema", "diff"])).toEqual({ changes: [] });
      expect(yield* project.stored).toEqual([{ c: "a", total: 3 }]);
    }),
  );
  it.effect.skipIf(!createUsers)(
    "stops for an account that sees only the view",
    () =>
      Effect.gen(function* () {
        const project = yield* existing();
        const { url } = yield* role(project.url, [
          `SHOW, SELECT ON ${project.database}.counts`,
          `SHOW, SELECT ON ${project.database}.t`,
        ]);
        yield* clickboxJson(
          [
            "migrate",
            "adopt",
            "--table",
            "t",
            "--table",
            "counts",
            project.migrations,
          ],
          url,
          /counts: Cannot see the table that holds the rows of counts\. Grant SHOW TABLES/,
          project.cwd,
        );
      }),
  );

  it.effect("ordinary views and queries read it like a table", () =>
    Effect.gen(function* () {
      const project = yield* adopted([
        table,
        view,
        "CREATE VIEW big AS SELECT c, total FROM counts WHERE total > 1",
      ]);
      expect(yield* project.exec(["schema", "diff"])).toEqual({ changes: [] });
      yield* project.addMigration(
        "big",
        "CREATE OR REPLACE VIEW big AS SELECT c, total AS sum FROM counts",
      );
      yield* project.addMigration("n", "ALTER TABLE t ADD COLUMN extra UInt8");
      const { confirmation } = yield* project.exec(["migrate", "plan"]);
      yield* project.exec([
        "migrate",
        "apply",
        ...(confirmation ? ["--confirm", confirmation] : []),
      ]);
      expect(yield* project.rows("SELECT c, sum FROM big")).toEqual([
        { c: "a", sum: 3 },
      ]);
      // The view follows the name of its source, as after a rebuild.
      yield* project.addMigration(
        "swap",
        "CREATE TABLE fresh (id UInt32, c String, n UInt8, extra UInt8) ENGINE = MergeTree ORDER BY (id, c);\nEXCHANGE TABLES t AND fresh",
      );
      const swap = yield* project.exec(["migrate", "plan"]);
      yield* project.exec(["migrate", "apply", "--confirm", swap.confirmation]);
      yield* project.command("INSERT INTO t VALUES (3, 'a', 4, 0)");
      expect(yield* project.stored).toEqual([{ c: "a", total: 7 }]);
      // A column that the view reads stays.
      yield* project.addMigration("gone", "ALTER TABLE t DROP COLUMN n");
      yield* project.exec(["migrate", "plan"], /counts/);
    }),
  );

  it.effect("is not created in another database", () =>
    Effect.gen(function* () {
      const project = yield* adopted();
      const target = yield* emptyProject;
      for (const command of ["plan", "apply"])
        yield* clickboxJson(
          ["migrate", command, project.migrations],
          target.url,
          /counts .*can only adopt one/,
          project.cwd,
        );
      expect(yield* target.rows("SHOW TABLES")).toEqual([]);
    }),
  );

  it.effect("is refused in a database that gives views no UUID", () =>
    Effect.gen(function* () {
      const project = yield* existing();
      const name = "ordinary_" + crypto.randomUUID().replaceAll("-", "");
      const target = new URL(project.url);
      const admin = yield* connect(project.url);
      const send = (query: string) =>
        Effect.tryPromise(() =>
          admin.command({
            query,
            clickhouse_settings: { allow_deprecated_database_ordinary: 1 },
          }),
        );
      yield* Effect.acquireRelease(
        send(`CREATE DATABASE ${name} ENGINE = Ordinary`),
        () => Effect.orDie(send(`DROP DATABASE IF EXISTS ${name}`)),
      );
      target.pathname = "/" + name;
      yield* send(`CREATE TABLE ${name}.t AS t`);
      yield* send(
        `CREATE MATERIALIZED VIEW ${name}.counts ENGINE = MergeTree ORDER BY c AS SELECT c FROM ${name}.t`,
      );
      yield* clickboxJson(
        ["migrate", "adopt", join(project.dir, "again/migrations")],
        target.href,
        /counts: .*only in a database that gives views a UUID/,
        project.cwd,
      );
    }),
  );

  it.effect("is dropped with its rows after an approval that says so", () =>
    Effect.gen(function* () {
      const project = yield* adopted([
        table,
        view,
        "CREATE VIEW big AS SELECT c FROM counts WHERE total > 1",
      ]);
      const generate = (args: string, failure?: RegExp) =>
        project.exec(
          ["migrate", "generate", "drop", ...args.split(" ")],
          failure,
        );
      yield* project.fs.remove(join(project.dir, "schema/counts.sql"));
      yield* project.fs.remove(join(project.dir, "schema/big.sql"));
      yield* generate(
        "--drop-view big",
        /counts: .*specify --drop-view counts/,
      );
      yield* generate(
        "--drop-view big --drop-view counts",
        /counts: the view keeps its own rows, and all of them will be lost\. .*--allow-destructive/,
      );
      const { sql } = yield* generate(
        "--drop-view big --drop-view counts --allow-destructive",
      );
      expect(sql).toEqual(["DROP VIEW big;", "DROP VIEW counts;"]);
      const plan = Effect.map(project.output(["migrate", "plan"]), (result) => {
        expect(result.stdout).not.toMatch(hiddenName);
        return JSON.parse(result.stdout) as {
          confirmation: string;
          statements: { warning: string }[];
        };
      });
      const first = yield* plan;
      expect(first.statements[1]!.warning).toMatch(
        /^The view keeps its own rows, and ClickHouse deletes them with it\. Dropping counts also deletes its internal table with 1 row \(\d+ bytes\)\.$/,
      );
      // More rows need no other approval, and a refusal names them too.
      yield* project.command("INSERT INTO t VALUES (3, 'b', 5)");
      yield* project.exec(
        ["migrate", "apply"],
        /Dropping counts also deletes its internal table with 2 rows .*--confirm/,
      );
      expect((yield* plan).confirmation).toBe(first.confirmation);
      yield* project.exec([
        "migrate",
        "apply",
        "--confirm",
        first.confirmation,
      ]);
      expect(yield* project.rows("SHOW TABLES")).toEqual([{ name: "t" }]);
      expect(yield* project.exec(["schema", "diff"])).toEqual({ changes: [] });
      // Its name can be used again.
      yield* project.addMigration(
        "again",
        "CREATE TABLE counts (id UInt32) ENGINE = MergeTree ORDER BY id",
      );
      yield* project.exec(["migrate", "apply"]);
      expect(yield* project.exec(["schema", "diff"])).toEqual({ changes: [] });
    }),
  );

  it.effect("push and restore never drop it", () =>
    Effect.gen(function* () {
      const project = yield* adopted();
      yield* project.fs.remove(join(project.dir, "schema/counts.sql"));
      yield* project.exec(
        "schema push --drop-view counts --allow-destructive".split(" "),
        /counts: .*schema push does not drop it/,
      );
      expect(yield* project.stored).toEqual([{ c: "a", total: 3 }]);
    }),
  );

  for (const what of ["view", "internal table"] as const)
    it.effect(`is not dropped if its ${what} was replaced`, () =>
      Effect.gen(function* () {
        const project = yield* dropping();
        const hidden = yield* project.hidden;
        const { confirmation } = yield* project.plan;
        const replace = Effect.gen(function* () {
          if (what === "view") {
            yield* project.command("RENAME TABLE counts TO original");
            yield* project.command(view);
          } else {
            yield* project.command(`CREATE TABLE other AS ${hidden}`);
            yield* project.command(`EXCHANGE TABLES ${hidden} AND other`);
          }
        });
        const server = yield* between(project.url, replace, (url) =>
          project.apply(
            confirmation,
            what === "view"
              ? /counts is not the view that was planned.*This statement was not sent/
              : /counts or its internal table is not the one that your migrations recorded.*This statement was not sent/,
            url,
          ),
        );
        expect(server.requests.some((r) => r.sql.startsWith("DROP"))).toBe(
          false,
        );
        expect(
          yield* project.rows(
            `SELECT c, total FROM ${what === "view" ? "original" : "other"}`,
          ),
        ).toEqual([{ c: "a", total: 3 }]);
        // Not in a new plan either.
        yield* project.exec(["migrate", "plan"], /counts/);
      }),
    );

  it.effect("is not dropped while something reads its internal table", () =>
    Effect.gen(function* () {
      const project = yield* dropping();
      const { confirmation } = yield* project.plan;
      const hidden = yield* project.hidden;
      const name = hidden.replaceAll("`", "");
      yield* project.command(
        "CREATE TABLE u (c String, total UInt64) ENGINE = MergeTree ORDER BY c",
      );
      for (const [kind, sql] of [
        ["VIEW", `CREATE VIEW reader AS SELECT c FROM ${hidden}`],
        ["VIEW", "CREATE VIEW reader AS SELECT c FROM counts"],
        [
          "VIEW",
          `CREATE MATERIALIZED VIEW reader TO u AS SELECT c, total FROM ${hidden}`,
        ],
        [
          "VIEW",
          `CREATE MATERIALIZED VIEW reader TO ${hidden} AS SELECT c, total FROM u`,
        ],
        [
          "TABLE",
          `CREATE TABLE reader AS u ENGINE = Merge(currentDatabase(), '^\\\\.inner_id')`,
        ],
        [
          "TABLE",
          `CREATE TABLE reader AS u ENGINE = Distributed('default', currentDatabase(), '${name}')`,
        ],
        [
          "TABLE",
          `CREATE TABLE reader ENGINE = Alias('${project.database}', '${name}') SETTINGS allow_experimental_alias_table_engine = 1`,
        ],
        [
          "TABLE",
          `CREATE TABLE reader ENGINE = Alias('${project.database}.${name}') SETTINGS allow_experimental_alias_table_engine = 1`,
        ],
        [
          "DICTIONARY",
          `CREATE DICTIONARY reader (c String, total UInt64) PRIMARY KEY c SOURCE(CLICKHOUSE(DB '${project.database}' TABLE '${name}')) LAYOUT(COMPLEX_KEY_HASHED()) LIFETIME(0)`,
        ],
      ] as const) {
        yield* project.command(sql);
        const { exitCode, stdout } = yield* project.output([
          "migrate",
          "apply",
          "--confirm",
          confirmation,
        ]);
        expect({ sql, exitCode, stdout }).toMatchObject({
          exitCode: 1,
          stdout: expect.stringMatching(/Live dependency .*counts/),
        });
        expect(stdout).not.toMatch(hiddenName);
        yield* project.command(`DROP ${kind} reader SYNC`);
      }
      expect(yield* project.stored).toEqual([{ c: "a", total: 3 }]);
    }),
  );

  it.effect("a drop with a lost reply is sent once and can be resolved", () =>
    Effect.gen(function* () {
      const project = yield* dropping();
      const name = (yield* project.hidden).replaceAll("`", "");
      const { confirmation } = yield* project.plan;
      const server = yield* proxy(project.url, {
        rules: [{ match: /^DROP VIEW/, fault: "loseResponse" }],
      });
      yield* project.apply(confirmation, /Unknown outcome/, server.url);
      yield* project.apply(confirmation, /Unknown outcome/, server.url);
      expect(
        server.requests.filter((r) => r.sql.startsWith("DROP")),
      ).toHaveLength(1);
      const [row] = yield* project.rows(
        `SELECT attempt FROM ${project.journal} WHERE database_name = currentDatabase() AND phase = 'started'`,
      );
      const { attempt } = row as { attempt: string };
      const [dropped] = yield* project.rows(
        `SELECT uuid FROM system.dropped_tables WHERE database = currentDatabase() AND table = '${name}'`,
      );
      // As long as the table is there, its rows are too.
      yield* project.command(
        `UNDROP TABLE \`${name}\` UUID '${(dropped as { uuid: string }).uuid}'`,
      );
      yield* project.exec(
        ["migrate", "resolve", attempt],
        /counts is gone, but its internal table still exists/,
      );
      yield* project.command(`DROP TABLE \`${name}\` SYNC`);
      yield* project.exec(["migrate", "resolve", attempt]);
      expect((yield* project.exec(["migrate", "apply"])).applied).toEqual([]);
      expect(yield* project.exec(["schema", "diff"])).toEqual({ changes: [] });
    }),
  );

  it.effect("a drop that ClickHouse refuses for its size can run later", () =>
    Effect.gen(function* () {
      const project = yield* dropping();
      const { confirmation } = yield* project.plan;
      const guarded = new URL(project.url);
      guarded.searchParams.set(
        "clickhouse_setting_max_table_size_to_drop",
        "1",
      );
      yield* project.apply(
        confirmation,
        /refused DROP VIEW \(TABLE_SIZE_EXCEEDS/,
        guarded.href,
      );
      expect(yield* project.stored).toEqual([{ c: "a", total: 3 }]);
      yield* project.apply((yield* project.plan).confirmation);
      expect(yield* project.views).toBe(0);
    }),
  );

  it.effect("records the drop of one that is gone, without running it", () =>
    Effect.gen(function* () {
      const project = yield* dropping();
      const present = yield* project.plan;
      yield* project.command("DROP VIEW counts");
      const { confirmation, warning } = yield* project.plan;
      expect(warning).toMatch(new RegExp("^" + gone));
      // The approval of a real drop does not cover this.
      yield* project.apply(present.confirmation, /not for|current approval/);
      const server = yield* proxy(project.url);
      yield* project.apply(confirmation, undefined, server.url);
      expect(server.requests.some((r) => r.sql.startsWith("DROP"))).toBe(false);
      expect(yield* project.exec(["schema", "diff"])).toEqual({ changes: [] });
    }),
  );

  it.effect("looks again right before it records that one is gone", () =>
    Effect.gen(function* () {
      const back = (hidden: string) =>
        `CREATE TABLE ${hidden} (c String) ENGINE = MergeTree ORDER BY c`;
      const refused = /counts is gone, but its internal table still exists/;
      const project = yield* dropping();
      const hidden = yield* project.hidden;
      yield* project.command("DROP VIEW counts");
      const { confirmation } = yield* project.plan;
      yield* between(project.url, project.command(back(hidden)), (url) =>
        project.apply(confirmation, refused, url),
      );
      yield* project.command(`DROP TABLE ${hidden} SYNC`);
      // Another view can take the name, too.
      const again = yield* project.plan;
      yield* between(project.url, project.command(view), (url) =>
        project.apply(again.confirmation, /something else has its name/, url),
      );
      yield* project.command("DROP VIEW counts SYNC");
      yield* project.apply((yield* project.plan).confirmation);

      const accepting = yield* adopted();
      const table = yield* accepting.hidden;
      yield* accepting.command("DROP VIEW counts");
      const accept =
        "schema accept --drop-view counts --allow-destructive".split(" ");
      const preview = yield* accepting.exec(accept);
      let reads = 0;
      yield* between(
        accepting.url,
        accepting.command(back(table)),
        (url) =>
          clickboxJson(
            [
              ...accept,
              accepting.migrations,
              "--confirm",
              preview.confirmation,
            ],
            url,
            /internal table still exists.* Nothing was recorded\. Delete /,
            accepting.cwd,
          ),
        // The second one comes right before the migration is written.
        ({ sql }) => sql.includes("engine='Dictionary'") && ++reads === 2,
      );
      expect(
        yield* accepting.rows(
          `SELECT phase FROM ${accepting.journal} WHERE phase = 'accepted'`,
        ),
      ).toEqual([]);
    }),
  );

  // Each of these leaves something that can hold the rows.
  const left: Record<
    string,
    readonly [
      change: (hidden: string, other: string) => readonly string[],
      refused: RegExp,
    ]
  > = {
    "its internal table is back": [
      (hidden) => [
        "RENAME TABLE counts TO other",
        `CREATE TABLE saved AS ${hidden}`,
        "DROP VIEW other SYNC",
        `RENAME TABLE saved TO ${hidden}`,
      ],
      /counts is gone, but its internal table still exists/,
    ],
    "it has another name": [
      () => ["RENAME TABLE counts TO other"],
      /Cannot prove that counts is gone/,
    ],
    "it is detached": [() => ["DETACH TABLE counts PERMANENTLY"], /counts/],
    "both are detached": [
      (hidden) => [
        "DETACH TABLE counts PERMANENTLY",
        `DETACH TABLE ${hidden} PERMANENTLY`,
      ],
      /Cannot prove that counts is gone/,
    ],
    "its internal table is in another database": [
      (hidden, other) => [
        `CREATE TABLE saved AS ${hidden}`,
        "DROP VIEW counts SYNC",
        `RENAME TABLE saved TO ${other}.${hidden}`,
      ],
      /counts is gone, but its internal table still exists/,
    ],
    "its internal table is detached in another database": [
      (hidden, other) => [
        `CREATE TABLE saved AS ${hidden}`,
        "DROP VIEW counts SYNC",
        `RENAME TABLE saved TO ${other}.${hidden}`,
        `DETACH TABLE ${other}.${hidden} PERMANENTLY`,
      ],
      /counts is gone, but its internal table still exists/,
    ],
    "another view has its name": [
      () => ["DROP VIEW counts SYNC", view],
      /Managed schema drift/,
    ],
  };
  for (const [name, [change, refused]] of Object.entries(left))
    it.effect(`does not count one as gone if ${name}`, () =>
      Effect.gen(function* () {
        const project = yield* dropping();
        const { database: other } = yield* emptyProject;
        for (const sql of change(yield* project.hidden, other))
          yield* project.command(sql);
        const { exitCode, stdout } = yield* project.output(["migrate", "plan"]);
        expect(exitCode).toBe(1);
        expect(stdout).toMatch(refused);
        expect(stdout).not.toMatch(hiddenName);
      }),
    );

  it.effect("accepts that one is gone, but only if its table is too", () =>
    Effect.gen(function* () {
      const project = yield* adopted();
      const hidden = yield* project.hidden;
      const accept =
        "schema accept --drop-view counts --allow-destructive".split(" ");
      yield* project.command("RENAME TABLE counts TO other");
      yield* project.exec(accept, /Cannot prove that counts is gone/);
      yield* project.command(`CREATE TABLE saved AS ${hidden}`);
      yield* project.command("DROP VIEW other SYNC");
      yield* project.command(`RENAME TABLE saved TO ${hidden}`);
      yield* project.exec(accept, /its internal table still exists/);
      yield* project.command(`DROP TABLE ${hidden} SYNC`);
      yield* project.exec(["schema", "accept"], /counts: .*--drop-view counts/);
      for (const action of ["push", "restore"])
        yield* project.exec(
          ["schema", action, "--allow-destructive"],
          /Missing managed table/,
        );
      const { confirmation, risks } = yield* project.exec(accept);
      expect(risks).toEqual([
        "counts: the view keeps its own rows, and all of them will be lost.",
      ]);
      yield* project.exec([...accept, "--confirm", confirmation]);
      yield* project.fs.remove(join(project.dir, "schema/counts.sql"));
      expect(yield* project.exec(["schema", "diff"])).toEqual({ changes: [] });
      expect((yield* project.exec(["migrate", "plan"])).pending).toBe(0);
      yield* project.exec(["migrate", "generate", "same", "--preview"]);
    }),
  );

  it.effect.skipIf(!createUsers)("needs to see everything that is left", () =>
    Effect.gen(function* () {
      const project = yield* dropping();
      const hidden = yield* project.hidden;
      yield* project.command("DETACH TABLE counts PERMANENTLY");
      yield* project.command(`DETACH TABLE ${hidden} PERMANENTLY`);
      const { name, url } = yield* role(project.url, [
        `SHOW, SELECT, INSERT, CREATE, ALTER ON ${project.database}.*`,
        `SHOW, SELECT, INSERT, CREATE, ALTER ON ${project.journal.split(".")[0]}.*`,
      ]);
      const plan = (failure: RegExp) =>
        clickboxJson(
          ["migrate", "plan", project.migrations],
          url,
          failure,
          project.cwd,
        );
      yield* plan(/Grant SELECT on system\.detached_tables/);
      yield* project.command(
        `GRANT SELECT ON system.detached_tables TO ${name}`,
      );
      yield* plan(/counts is gone\. It is detached/);
      // It hides what is left without an error.
      for (const table of ["tables", "detached_tables"]) {
        const policy = `${name} ON system.${table}`;
        yield* Effect.acquireUseRelease(
          project.command(
            `CREATE ROW POLICY ${policy} USING ${table === "tables" ? "name != 'other'" : `database != '${project.database}'`} TO ${name}`,
          ),
          () => plan(new RegExp(`every row of system\\.${table}\\.`)),
          () => Effect.orDie(project.command(`DROP ROW POLICY ${policy}`)),
        );
      }
      // The plan of a query that says nothing about what it reads proves nothing.
      const vague = yield* proxy(project.url, {
        rules: [
          {
            match: /^EXPLAIN PLAN SELECT uuid FROM system/,
            fault: {
              rewrite: (sql) =>
                sql.replace(
                  /^EXPLAIN PLAN SELECT uuid FROM system\.\w+/,
                  "SELECT 'Expression' AS explain",
                ),
            },
          },
        ],
      });
      yield* clickboxJson(
        ["migrate", "plan", project.migrations],
        vague.url,
        /every row of system\.tables\./,
        project.cwd,
      );
      // Without a grant for the whole database, another name stays hidden.
      const narrow = yield* role(project.url, [
        ...["counts", "events", hidden].map(
          (table) => `SHOW ON ${project.database}.${table}`,
        ),
        `SHOW, SELECT, INSERT, CREATE, ALTER ON ${project.journal.split(".")[0]}.*`,
        "SELECT ON system.*",
      ]);
      yield* clickboxJson(
        ["migrate", "plan", project.migrations],
        narrow.url,
        /whether counts is gone\. Grant SHOW TABLES on this database/,
        project.cwd,
      );
    }),
  );
});
