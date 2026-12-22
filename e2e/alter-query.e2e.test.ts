import { join } from "node:path";
import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { emptyProject, serverTests } from "./server.ts";

const tables = [
  "CREATE TABLE s (id UInt32, x UInt32) ENGINE = MergeTree ORDER BY id",
  "CREATE TABLE t (id UInt32, n UInt64) ENGINE = SummingMergeTree ORDER BY id",
];
const view = (query: string) =>
  "CREATE MATERIALIZED VIEW v TO t AS SELECT " + query;
const counts = "id, count() AS n FROM s GROUP BY id";
const uuid =
  "SELECT toString(uuid) AS uuid FROM system.tables WHERE database = currentDatabase() AND name = 'v'";

serverTests("View query changes", (it) => {
  it.effect("generated changes keep the view and its results", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      const schema = (next: readonly string[]) =>
        project.file("schema/all.sql", next.join(";\n"));
      yield* schema([...tables, view(counts)]);
      yield* project.exec(["migrate", "generate", "initial"]);
      yield* project.exec(["migrate", "apply"]);
      yield* project.command("INSERT INTO s VALUES (1, 10), (1, 20)");
      const before = yield* project.rows(uuid);
      yield* schema([
        tables[0]!,
        tables[1]!.replace("n UInt64", "n UInt64, total UInt64"),
        view(
          "id, count() AS n, sum(x) AS total FROM s WHERE x > 5 GROUP BY id",
        ),
      ]);
      yield* project.exec(
        ["migrate", "generate", "totals"],
        /--preserve-history/,
      );
      const { sql } = yield* project.exec([
        "migrate",
        "generate",
        "totals",
        "--preserve-history",
      ]);
      expect(sql).toEqual([
        "ALTER TABLE t ADD COLUMN total UInt64;",
        "ALTER TABLE v MODIFY QUERY SELECT id, count() AS n, sum(x) AS total FROM s WHERE x > 5 GROUP BY id;",
      ]);
      const plan = yield* project.exec(["migrate", "plan"]);
      expect(plan.statements.at(-1).warning).toMatch(
        /^Only rows inserted later use the new query/,
      );
      yield* project.exec(["migrate", "apply"], /require current approval/);
      yield* project.exec(["migrate", "apply", "--confirm", plan.confirmation]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
      expect(yield* project.rows(uuid)).toEqual(before);
      yield* project.command("INSERT INTO s VALUES (1, 30), (2, 1)");
      expect(
        yield* project.rows(
          "SELECT id, toUInt32(sum(n)) AS n, toUInt32(sum(total)) AS total FROM t GROUP BY id",
        ),
      ).toEqual([{ id: 1, n: 3, total: 30 }]);
      // Back again: the view stops writing the column before it goes away.
      yield* schema([...tables, view(counts)]);
      const back = yield* project.exec([
        "migrate",
        "generate",
        "back",
        "--preserve-history",
        "--allow-destructive",
      ]);
      expect(back.sql).toEqual([
        "ALTER TABLE v MODIFY QUERY SELECT id, count() AS n FROM s GROUP BY id;",
        "ALTER TABLE t DROP COLUMN total;",
      ]);
      const { confirmation } = yield* project.exec(["migrate", "plan"]);
      yield* project.exec(["migrate", "apply", "--confirm", confirmation]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
    }),
  );

  it.effect("a lost reply is resolved against the same view only", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration(
        "initial",
        [...tables, view(counts)].join(";\n"),
      );
      yield* project.exec(["migrate", "apply"]);
      const next = "id, sum(x) AS n FROM s GROUP BY id";
      yield* project.addMigration(
        "sum",
        "ALTER TABLE v MODIFY QUERY SELECT " + next,
      );
      const plan = yield* project.exec(["migrate", "plan"]);
      yield* project.exec(["migrate", "apply", "--confirm", plan.confirmation]);
      const [row] = yield* project.rows(
        `SELECT attempt FROM ${project.journal} WHERE database_name = currentDatabase() AND phase = 'succeeded' AND endsWith(path, '_sum/migration.sql')`,
      );
      const { attempt } = row as { attempt: string };
      yield* project.command(
        `ALTER TABLE ${project.journal} DELETE WHERE attempt = '${attempt}' AND phase = 'succeeded' SETTINGS mutations_sync = 1`,
      );
      yield* project.exec(["migrate", "apply"], /Unknown outcome/);
      yield* project.command("RENAME TABLE v TO original");
      yield* project.command(view(next));
      yield* project.exec(
        ["migrate", "resolve", attempt],
        /Cannot prove the change on the original table/,
      );
      yield* project.command("DROP TABLE v SYNC");
      yield* project.command("RENAME TABLE original TO v");
      yield* project.exec(["migrate", "resolve", attempt]);
      expect((yield* project.exec(["migrate", "apply"])).applied).toEqual([]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
    }),
  );

  it.effect.each<readonly [string, readonly string[], string | undefined]>([
    [
      "an unmanaged view",
      [
        "CREATE MATERIALIZED VIEW other TO u AS WITH a AS (SELECT id FROM t) SELECT id FROM a",
      ],
      "other",
    ],
    [
      "names with dots and parentheses",
      [
        "CREATE TABLE `a.b` (id UInt32) ENGINE = MergeTree ORDER BY id",
        "CREATE MATERIALIZED VIEW `x(` TO `a.b` AS SELECT id FROM t",
        "CREATE MATERIALIZED VIEW `y TO z` TO u AS SELECT id FROM `a.b` WHERE hex(id) != x'41'",
      ],
      "x(",
    ],
    [
      "a refreshable view, which is no loop",
      [
        "CREATE MATERIALIZED VIEW other REFRESH EVERY 1 YEAR APPEND TO u AS SELECT id FROM t",
      ],
      undefined,
    ],
    [
      "a joined table, which is no loop",
      [
        "CREATE TABLE r (id UInt32) ENGINE = MergeTree ORDER BY id",
        "CREATE MATERIALIZED VIEW other TO u AS SELECT r.id AS id FROM r JOIN t USING id",
      ],
      undefined,
    ],
    ["an inner table", ["inner"], "inner"],
  ])("follows inserts through %s", ([, objects, through]) =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration(
        "initial",
        [
          ...["s", "t", "u"].map(
            (t) =>
              `CREATE TABLE ${t} (id UInt32) ENGINE = MergeTree ORDER BY id`,
          ),
          view("id FROM s"),
        ].join(";\n"),
      );
      yield* project.exec(["migrate", "apply"]);
      for (const sql of objects)
        if (sql !== "inner") yield* project.command(sql);
        else {
          yield* project.command(
            "CREATE MATERIALIZED VIEW inner ENGINE = MergeTree ORDER BY id AS SELECT id FROM t",
          );
          const [table] = yield* project.rows(
            "SELECT name FROM system.tables WHERE database = currentDatabase() AND startsWith(name, '.inner')",
          );
          yield* project.command(
            `CREATE MATERIALIZED VIEW last TO u AS SELECT id FROM \`${(table as { name: string }).name}\``,
          );
        }
      const loop = yield* project.addMigration(
        "loop",
        "ALTER TABLE v MODIFY QUERY SELECT id FROM u",
      );
      if (through === undefined) {
        const { confirmation } = yield* project.exec(["migrate", "plan"]);
        yield* project.exec(["migrate", "apply", "--confirm", confirmation]);
        yield* project.command("INSERT INTO u VALUES (1)");
        return;
      }
      const refusal = new RegExp(
        `through ${project.database}\\.${RegExp.escape(through)}, which Clickbox does not manage\\. Every insert into u would fail`,
      );
      for (const command of ["plan", "apply"])
        yield* project.exec(["migrate", command], refusal);
      yield* project.fs.remove(join(project.migrations, loop), {
        recursive: true,
      });
      yield* project.addMigration(
        "filter",
        "ALTER TABLE v MODIFY QUERY SELECT id FROM s WHERE id IN (SELECT id FROM u)",
      );
      const plan = yield* project.exec(["migrate", "plan"]);
      yield* project.exec(["migrate", "apply", "--confirm", plan.confirmation]);
      yield* project.command("INSERT INTO s VALUES (1)");
    }),
  );

  it.effect("a query whose results do not fit is refused before it runs", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration(
        "initial",
        [...tables, view(counts)].join(";\n"),
      );
      yield* project.exec(["migrate", "apply"]);
      yield* project.addMigration(
        "broken",
        "ALTER TABLE v MODIFY QUERY SELECT id, [x] AS n FROM s",
      );
      for (const command of ["check", "plan"])
        yield* project.exec(
          ["migrate", command],
          /View v returns n as Array\(UInt32\), which ClickHouse cannot convert/,
        );
    }),
  );
});
