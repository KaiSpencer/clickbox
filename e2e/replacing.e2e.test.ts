import { join } from "node:path";
import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { clickboxJson } from "./fixtures.ts";
import {
  connect,
  createUsers,
  emptyProject,
  role,
  serverTests,
} from "./server.ts";

const tables = [
  "CREATE TABLE s (id UInt32) ENGINE = MergeTree ORDER BY id",
  "CREATE TABLE t (id UInt32) ENGINE = MergeTree ORDER BY id",
  "CREATE TABLE other (id UInt32) ENGINE = MergeTree ORDER BY id",
];
const replacing =
  "CREATE MATERIALIZED VIEW w REFRESH EVERY 1 YEAR TO t EMPTY AS SELECT id FROM s";

// Clickbox cannot manage a view with REFRESH and without APPEND, but someone
// else can create one that writes to a managed table.
serverTests("Unmanaged views that replace a managed table", (it) => {
  it.effect("protects the table before and after the first refresh", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration("tables", tables.join(";\n"));
      yield* project.exec(["migrate", "apply"]);
      yield* project.command(replacing);

      // Nothing has changed yet, so only changes to t are refused.
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
      yield* project.addMigration(
        "other",
        "ALTER TABLE other ADD COLUMN n UInt8",
      );
      yield* project.exec(["migrate", "apply"]);
      const change = yield* project.addMigration(
        "change",
        "ALTER TABLE t MODIFY COMMENT 'daily'",
      );
      const undone =
        /View \w+\.w, which Clickbox does not manage, replaces t on every refresh, which can undo this change/;
      yield* project.exec(["migrate", "plan"], undone);
      yield* project.exec(["migrate", "apply"], undone);
      yield* project.fs.remove(join(project.migrations, change), {
        recursive: true,
      });

      yield* project.command("INSERT INTO s VALUES (1)");
      yield* project.command("SYSTEM REFRESH VIEW w");
      yield* project.command("SYSTEM WAIT VIEW w");
      yield* project.exec(
        ["schema", "diff"],
        /"change":"replaced".*"view":"\w+\.w"/,
      );
      yield* project.exec(
        ["migrate", "plan"],
        /Managed schema drift.*View \w+\.w replaces t on every refresh/,
      );
      yield* project.exec(
        ["schema", "accept"],
        /View \w+\.w replaces this table on every refresh. Drop that view/,
      );

      yield* project.command("DROP VIEW w");
      const { confirmation } = yield* project.exec(["schema", "accept"]);
      yield* project.exec(["schema", "accept", "--confirm", confirmation]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
      yield* project.addMigration(
        "change",
        "ALTER TABLE t MODIFY COMMENT 'daily'",
      );
      yield* project.exec(["migrate", "apply"]);
      expect(yield* project.rows("SELECT id FROM t")).toEqual([{ id: 1 }]);
    }),
  );

  it.effect("schema restore leaves the table alone", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration("tables", tables.join(";\n"));
      yield* project.exec(["migrate", "apply"]);
      yield* project.command(replacing);
      const flags = ["--preserve-history", "--allow-destructive"];
      const refused =
        /View \w+\.w.* replaces .* on every refresh, which can undo this change/;
      // Local replay cannot run this setting, so restore resets it separately.
      yield* project.command(
        "ALTER TABLE t MODIFY SETTING storage_policy = 'default'",
      );
      yield* project.exec(["schema", "restore", ...flags], refused);
      yield* project.command("ALTER TABLE t RESET SETTING storage_policy");
      yield* project.command("ALTER TABLE t MODIFY COMMENT 'by hand'");
      yield* project.exec(["schema", "restore", ...flags], refused);
      yield* project.command("DROP VIEW w");
      const { sql } = yield* project.exec(["schema", "restore", ...flags]);
      expect(sql).toHaveLength(1);
    }),
  );

  it.effect(
    "adoption skips temporary tables and refuses the replaced one",
    () =>
      Effect.gen(function* () {
        const project = yield* emptyProject;
        for (const directory of [
          project.migrations,
          join(project.migrations, "..", "schema"),
        ])
          yield* project.fs.remove(directory, { recursive: true, force: true });
        // What a server crash leaves behind.
        const leftover = ".tmp.inner_id." + crypto.randomUUID();
        for (const sql of [
          ...tables,
          replacing,
          `CREATE TABLE \`${leftover}\` AS t`,
        ])
          yield* project.command(sql);
        const refused = /t: View \w+\.w replaces this table on every refresh/;
        yield* project.exec(["migrate", "adopt", "--table", "t"], refused);
        yield* project.command("DROP VIEW w");
        const adopted = yield* project.exec(["migrate", "adopt"]);
        expect(adopted.objects).toEqual(["other", "s", "t"]);
        expect(adopted.skipped).toEqual([leftover]);
        // The view can also appear between the export and the record.
        yield* project.command(replacing);
        yield* project.exec(["migrate", "adopt", "--apply"], refused);
        yield* project.command("DROP VIEW w");
        yield* project.exec(["migrate", "adopt", "--apply"]);
        expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
      }),
  );
});

const uuid =
  "SELECT toString(uuid) AS uuid FROM system.tables WHERE database = currentDatabase() AND name = 't'";
const created = (query = "id FROM s") =>
  `CREATE MATERIALIZED VIEW v REFRESH EVERY 1 YEAR TO t EMPTY AS SELECT ${query}`;

const managed = Effect.gen(function* () {
  const project = yield* emptyProject;
  const confirm = Effect.gen(function* () {
    const plan = yield* project.exec(["migrate", "plan"]);
    yield* project.exec(["migrate", "apply", "--confirm", plan.confirmation]);
    expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
    return plan;
  });
  const refresh = Effect.gen(function* () {
    yield* project.command("SYSTEM REFRESH VIEW v");
    yield* project.command("SYSTEM WAIT VIEW v");
  });
  const attempt = (name: string) =>
    Effect.gen(function* () {
      const [row] = yield* project.rows(
        `SELECT attempt FROM ${project.journal} WHERE database_name = currentDatabase() AND phase = 'succeeded' AND path LIKE '%_${name}/%' ORDER BY path LIMIT 1`,
      );
      return (row as { attempt: string }).attempt;
    });
  // Forgets that a statement succeeded, as when its reply is lost.
  const forget = (id: string) =>
    project.command(
      `ALTER TABLE ${project.journal} DELETE WHERE attempt = '${id}' AND phase = 'succeeded' SETTINGS mutations_sync = 1`,
    );
  yield* project.addMigration("tables", tables.join(";\n"));
  yield* project.exec(["migrate", "apply"]);
  yield* project.command("INSERT INTO s VALUES (1), (2)");
  return { ...project, confirm, refresh, attempt, forget };
});

serverTests("Managed views that replace their table", (it) => {
  it.effect("follows a view and its table through refreshes and changes", () =>
    Effect.gen(function* () {
      const project = yield* managed;
      yield* project.command("INSERT INTO t VALUES (9)");
      yield* project.addMigration("view", created());
      const plan = yield* project.exec(["migrate", "plan"]);
      expect(plan.changes[0].dataImpact).toBe("destructive");
      expect(plan.statements.at(-1).warning).toBe(
        "Each refresh deletes all rows in t and replaces them with the result of this query.",
      );
      expect(plan.statements.at(-1).backfill).toBeUndefined();
      yield* project.exec(["migrate", "apply"], /require current approval/);
      yield* project.confirm;
      expect(yield* project.rows("SELECT id FROM t")).toEqual([{ id: 9 }]);

      const before = yield* project.rows(uuid);
      yield* project.refresh;
      expect(yield* project.rows(uuid)).not.toEqual(before);
      expect(yield* project.rows("SELECT id FROM t ORDER BY id")).toEqual([
        { id: 1 },
        { id: 2 },
      ]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);

      const refused = yield* project.addMigration(
        "refused",
        "ALTER TABLE t ADD COLUMN n UInt8",
      );
      yield* project.exec(["migrate", "plan"], /View v replaces t on every/);
      yield* project.fs.remove(join(project.migrations, refused), {
        recursive: true,
      });

      // An approval stays valid while the view keeps replacing the table.
      yield* project.addMigration(
        "change",
        [
          "DROP VIEW v",
          "ALTER TABLE t ADD COLUMN n UInt8 DEFAULT 7",
          "ALTER TABLE t MODIFY COMMENT 'daily'",
          created("id, 5 AS n FROM s"),
        ].join(";\n"),
      );
      const change = yield* project.exec(["migrate", "plan"]);
      expect(
        change.statements.slice(-4).map((s: { warning?: string }) => s.warning),
      ).toEqual([
        "The table keeps the rows of the last refresh.",
        undefined,
        undefined,
        "Each refresh deletes all rows in t and replaces them with the result of this query.",
      ]);
      yield* project.refresh;
      yield* project.exec([
        "migrate",
        "apply",
        "--confirm",
        change.confirmation,
      ]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
      yield* project.refresh;
      expect(yield* project.rows("SELECT id, n FROM t ORDER BY id")).toEqual([
        { id: 1, n: 5 },
        { id: 2, n: 5 },
      ]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);

      yield* project.addMigration(
        "query",
        "ALTER TABLE v MODIFY QUERY SELECT id, 6 AS n FROM s;\nALTER TABLE v MODIFY REFRESH EVERY 2 YEAR",
      );
      const query = yield* project.confirm;
      expect(
        query.statements.slice(-2).map((s: { warning?: string }) => s.warning),
      ).toEqual([
        "The next refresh replaces the rows using the new query.",
        "The view follows the new schedule from now on, and each refresh still replaces all rows.",
      ]);
      yield* project.refresh;
      expect(yield* project.rows("SELECT DISTINCT n FROM t")).toEqual([
        { n: 6 },
      ]);

      // Once the view is gone, the UUID identifies the table again.
      yield* project.addMigration("remove", "DROP VIEW v");
      yield* project.confirm;
      yield* project.command("CREATE TABLE copy AS t");
      yield* project.command("EXCHANGE TABLES t AND copy");
      yield* project.exec(["schema", "diff"], /"change":"replaced"/);
    }),
  );

  it.effect("needs no approval beside a table that it creates", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration("all", [...tables, created()].join(";\n"));
      yield* project.exec(["migrate", "apply"]);
      yield* project.command("SYSTEM REFRESH VIEW v");
      yield* project.command("SYSTEM WAIT VIEW v");
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
      // Changing APPEND needs another view.
      yield* project.addMigration(
        "append",
        "DROP VIEW v;\n" + created().replace("TO t", "APPEND TO t"),
      );
      const plan = yield* project.exec(["migrate", "plan"]);
      expect(plan.statements.at(-1).warning).toBe(
        "Existing rows remain, and each refresh adds to them.",
      );
      yield* project.exec(["migrate", "apply", "--confirm", plan.confirmation]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
    }),
  );

  it.effect("a change made during a slow refresh is kept", () =>
    Effect.gen(function* () {
      const project = yield* managed;
      // Takes seconds, because it hashes millions of values for each row.
      yield* project.addMigration(
        "view",
        created(
          "toUInt32(id + arraySum(x -> cityHash64(SHA512(toString(x))) % 2, range(4000000 + id)) * 0) AS id FROM s",
        ),
      );
      yield* project.confirm;
      yield* project.addMigration(
        "change",
        [
          "DROP VIEW v",
          "ALTER TABLE t ADD COLUMN n UInt8 DEFAULT 7",
          created("id, 5 AS n FROM s"),
        ].join(";\n"),
      );
      const plan = yield* project.exec(["migrate", "plan"]);
      yield* project.command("SYSTEM REFRESH VIEW v");
      const building =
        "SELECT 1 FROM system.tables WHERE database = currentDatabase() AND startsWith(name, '.tmp.inner_id.')";
      let running = yield* project.rows(building);
      for (let i = 0; i < 100 && !running.length; i++) {
        yield* Effect.sleep(20);
        running = yield* project.rows(building);
      }
      expect(running).toHaveLength(1);
      yield* project.exec(["migrate", "apply", "--confirm", plan.confirmation]);
      // Longer than the refresh would have taken.
      yield* Effect.sleep(3000);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
      yield* project.refresh;
      expect(yield* project.rows("SELECT DISTINCT n FROM t")).toEqual([
        { n: 5 },
      ]);
    }),
  );

  it.effect("resolves lost replies although the table was replaced", () =>
    Effect.gen(function* () {
      const project = yield* managed;
      yield* project.addMigration("view", created());
      yield* project.confirm;
      const create = yield* project.attempt("view");
      yield* project.forget(create);
      yield* project.exec(["migrate", "apply"], /Unknown outcome/);
      yield* project.refresh;
      yield* project.exec(["migrate", "resolve", create]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);

      yield* project.addMigration("remove", "DROP VIEW v");
      yield* project.confirm;
      const drop = yield* project.attempt("remove");
      yield* project.forget(drop);
      yield* project.exec(["migrate", "resolve", drop]);
      const [event] = yield* project.rows(
        `SELECT table_ids FROM ${project.journal} WHERE attempt = '${drop}' AND phase = 'verified'`,
      );
      const [table] = yield* project.rows(uuid);
      expect(JSON.parse((event as { table_ids: string }).table_ids)).toEqual([
        ["t", (table as { uuid: string }).uuid],
      ]);
      yield* project.addMigration("change", "ALTER TABLE t MODIFY COMMENT 'x'");
      yield* project.exec(["migrate", "apply"]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
    }),
  );

  it.effect("a view that is still there does not resolve a DROP VIEW", () =>
    Effect.gen(function* () {
      const project = yield* managed;
      yield* project.addMigration("view", created());
      yield* project.confirm;
      yield* project.addMigration("remove", "DROP VIEW v");
      yield* project.confirm;
      const drop = yield* project.attempt("remove");
      yield* project.forget(drop);
      yield* project.command(created());
      yield* project.exec(
        ["migrate", "resolve", drop],
        /Cannot prove the intended change is present/,
      );
    }),
  );

  it.effect("refuses other views on the server that it would break", () =>
    Effect.gen(function* () {
      const project = yield* managed;
      yield* project.addMigration("view", created());
      yield* project.command(
        "CREATE MATERIALIZED VIEW w TO t AS SELECT id FROM other",
      );
      yield* project.exec(
        ["migrate", "plan"],
        /would delete the rows that \w+\.w writes/,
      );
      yield* project.command("DROP VIEW w");
      yield* project.command(
        "CREATE MATERIALIZED VIEW w TO other AS SELECT id FROM t",
      );
      yield* project.exec(
        ["migrate", "plan"],
        /Refreshed rows of t do not reach incremental views, and \w+\.w/,
      );
      yield* project.command("DROP VIEW w");
      yield* project.confirm;
    }),
  );

  it.effect("generates and reverts changes to the view and its table", () =>
    Effect.gen(function* () {
      const project = yield* managed;
      yield* project.fs.remove(join(project.dir, "schema", "events.sql"));
      const schema = (next: readonly string[]) =>
        project.file("schema/all.sql", next.join(";\n"));
      const generate = (name: string, ...flags: string[]) =>
        project.exec(["migrate", "generate", name, ...flags]);
      const ids = "SELECT id FROM t ORDER BY id";

      yield* schema([...tables, created()]);
      yield* project.exec(
        ["migrate", "generate", "view"],
        /each refresh deletes all rows in t.*--allow-destructive/,
      );
      expect((yield* generate("view", "--allow-destructive")).sql).toHaveLength(
        1,
      );
      yield* project.confirm;
      yield* project.refresh;

      const before = yield* project.rows(
        "SELECT toString(uuid) AS uuid FROM system.tables WHERE database = currentDatabase() AND name = 'v'",
      );
      yield* schema([...tables, created("id + 10 AS id FROM s")]);
      expect((yield* generate("query")).sql).toEqual([
        "ALTER TABLE v MODIFY QUERY SELECT id + 10 AS id FROM s;",
      ]);
      yield* project.confirm;
      yield* project.refresh;
      expect(
        yield* project.rows(
          "SELECT toString(uuid) AS uuid FROM system.tables WHERE database = currentDatabase() AND name = 'v'",
        ),
      ).toEqual(before);
      expect(yield* project.rows(ids)).toEqual([{ id: 11 }, { id: 12 }]);

      yield* schema([
        tables[0]!,
        tables[1]!.replace("(id UInt32", "(id UInt32, n UInt8 DEFAULT 7"),
        tables[2]!,
        created("id + 10 AS id FROM s"),
      ]);
      const { sql } = yield* generate("column", "--allow-destructive");
      expect(sql).toHaveLength(3);
      expect(sql.slice(0, 2)).toEqual([
        "DROP VIEW v;",
        "ALTER TABLE t ADD COLUMN n UInt8 DEFAULT 7;",
      ]);
      yield* project.confirm;
      // The rows stay until the next refresh.
      expect(yield* project.rows(ids)).toEqual([{ id: 11 }, { id: 12 }]);
      yield* project.refresh;
      expect(yield* project.rows("SELECT DISTINCT n FROM t")).toEqual([
        { n: 7 },
      ]);

      const column = (yield* project.fs.readDirectory(project.migrations)).find(
        (name) => name.endsWith("_column"),
      )!;
      yield* schema([...tables, created("id + 10 AS id FROM s")]);
      const reverted = yield* project.exec([
        "migrate",
        "revert",
        column,
        "--allow-destructive",
      ]);
      expect(reverted.sql.slice(0, 2)).toEqual([
        "DROP VIEW v;",
        "ALTER TABLE t DROP COLUMN n;",
      ]);
      yield* project.confirm;
      yield* project.refresh;
      expect(yield* project.rows(ids)).toEqual([{ id: 11 }, { id: 12 }]);
    }),
  );

  it.effect("accept records a changed table and a dropped view", () =>
    Effect.gen(function* () {
      const project = yield* managed;
      yield* project.addMigration("view", created());
      yield* project.confirm;
      yield* project.refresh;
      const accept = (...flags: string[]) =>
        Effect.gen(function* () {
          const command = ["schema", "accept", "--allow-destructive", ...flags];
          const { confirmation, sql } = yield* project.exec(command);
          yield* project.exec([...command, "--confirm", confirmation]);
          expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
          return sql;
        });

      yield* project.command("ALTER TABLE t ADD COLUMN n UInt8");
      const changed = yield* accept();
      expect(changed.slice(0, 2)).toEqual([
        "DROP VIEW v;",
        "ALTER TABLE t ADD COLUMN n UInt8;",
      ]);
      // Accepting changes nothing on the server.
      yield* project.refresh;
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);

      yield* project.command(
        "ALTER TABLE v MODIFY QUERY SELECT id, 3 AS n FROM s",
      );
      expect(yield* accept()).toEqual([
        expect.stringMatching(/^ALTER TABLE v MODIFY QUERY/),
      ]);

      yield* project.command("DROP VIEW v");
      const dropped = [
        "schema",
        "accept",
        "--allow-destructive",
        "--drop-view",
        "v",
      ];
      const { confirmation } = yield* project.exec(dropped);
      // Another table with the same definition needs another approval.
      yield* project.command("CREATE TABLE copy AS t");
      yield* project.command("EXCHANGE TABLES t AND copy");
      yield* project.exec(
        [...dropped, "--confirm", confirmation],
        /Stale approval/,
      );
      expect(yield* accept("--drop-view", "v")).toEqual(["DROP VIEW v;"]);
      // From here on the UUID identifies the table again.
      yield* project.command("EXCHANGE TABLES t AND copy");
      yield* project.exec(["schema", "diff"], /"change":"replaced"/);
    }),
  );

  it.effect("accept records that a view now replaces its table", () =>
    Effect.gen(function* () {
      const project = yield* managed;
      const append = created().replace("TO t", "APPEND TO t");
      yield* project.addMigration("view", append);
      yield* project.exec(["migrate", "apply"]);
      yield* project.command("DROP VIEW v");
      yield* project.command(created());
      yield* project.refresh;
      yield* project.exec(["schema", "diff"], /"change":"replaced"/);
      yield* project.exec(
        ["schema", "restore", "--preserve-history", "--allow-destructive"],
        /View \w+\.v replaces this table on every refresh/,
      );
      const command = ["schema", "accept", "--allow-destructive"];
      const { confirmation } = yield* project.exec(command);
      // The approval stays valid after a refresh.
      yield* project.refresh;
      yield* project.exec([...command, "--confirm", confirmation]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
      yield* project.refresh;
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
    }),
  );

  it.effect("restore and push change the table around its view", () =>
    Effect.gen(function* () {
      const project = yield* managed;
      yield* project.addMigration("view", created());
      yield* project.confirm;
      yield* project.refresh;
      const run = (action: string) =>
        Effect.gen(function* () {
          const command = ["schema", action, "--allow-destructive"];
          const { confirmation, sql } = yield* project.exec(command);
          yield* project.exec([...command, "--confirm", confirmation]);
          return sql;
        });
      const clean = Effect.gen(function* () {
        expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
        yield* project.refresh;
        expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
      });

      yield* project.command("ALTER TABLE t ADD COLUMN n UInt8");
      expect((yield* run("restore")).slice(0, 2)).toEqual([
        "DROP VIEW v;",
        "ALTER TABLE t DROP COLUMN n;",
      ]);
      yield* clean;

      yield* project.command(
        "ALTER TABLE v MODIFY QUERY SELECT id + 1 AS id FROM s",
      );
      expect((yield* run("restore"))[0]).toBe("DROP VIEW v;");
      yield* clean;

      yield* project.command("DROP VIEW v");
      expect(yield* run("restore")).toEqual([
        expect.stringMatching(/^CREATE MATERIALIZED VIEW v .* EMPTY AS/),
      ]);
      yield* clean;

      yield* project.fs.remove(join(project.dir, "schema", "events.sql"));
      yield* project.file(
        "schema/all.sql",
        [
          tables[0]!,
          tables[1]!.replace("(id UInt32", "(id UInt32, n UInt8"),
          tables[2]!,
          created("id, 5 AS n FROM s"),
        ].join(";\n"),
      );
      expect((yield* run("push")).slice(0, 2)).toEqual([
        "DROP VIEW v;",
        "ALTER TABLE t ADD COLUMN n UInt8;",
      ]);
      yield* project.refresh;
      expect(yield* project.rows("SELECT DISTINCT n FROM t")).toEqual([
        { n: 5 },
      ]);
    }),
  );

  it.effect("adopts a view together with its table", () =>
    Effect.gen(function* () {
      const project = yield* managed;
      yield* project.command(created());
      yield* project.refresh;
      for (const directory of ["migrations", "schema"])
        yield* project.fs.remove(join(project.dir, directory), {
          recursive: true,
          force: true,
        });
      yield* project.exec(
        ["migrate", "adopt", "--table", "s", "--table", "t"],
        /t: View \w+\.v replaces this table on every refresh. Adopt that view too/,
      );
      yield* project.exec(
        ["migrate", "adopt", "--table", "s", "--table", "v"],
        /Include dependency --table t/,
      );
      const other = "CREATE MATERIALIZED VIEW w TO t AS SELECT id FROM other";
      yield* project.command(other);
      yield* project.exec(["migrate", "adopt"], /would delete the rows/);
      yield* project.exec(
        ["migrate", "adopt", "--table", "s", "--table", "t", "--table", "v"],
        /would delete the rows that \w+\.w writes/,
      );
      yield* project.command("DROP VIEW w");
      yield* project.exec(["migrate", "adopt"]);
      // A refresh in between changes nothing that the baseline records.
      yield* project.refresh;
      yield* project.exec(["migrate", "adopt", "--apply"]);
      yield* project.refresh;
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);

      yield* project.addMigration("remove", "DROP VIEW v");
      yield* project.confirm;
      yield* project.command("CREATE TABLE copy AS t");
      yield* project.command("EXCHANGE TABLES t AND copy");
      yield* project.exec(["schema", "diff"], /"change":"replaced"/);
    }),
  );

  it.effect("a backfill cannot use the table", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration(
        "counts",
        [
          tables[0],
          "CREATE TABLE totals (id UInt32, n UInt64) ENGINE = MergeTree ORDER BY id",
          "CREATE MATERIALIZED VIEW counts TO totals AS SELECT id, count() AS n FROM s GROUP BY id",
        ].join(";\n"),
      );
      yield* project.exec(["migrate", "apply"]);
      yield* project.exec([
        "backfill",
        "create",
        "job",
        "--view",
        "counts",
        "--from",
        "0",
        "--to",
        "10",
        "--batch-size",
        "10",
      ]);
      const query =
        "REFRESH EVERY 1 YEAR TO totals EMPTY AS SELECT id, count() AS n FROM s GROUP BY id";
      yield* project.command("CREATE MATERIALIZED VIEW w " + query);
      yield* project.exec(
        ["backfill", "run", "job", "--ingestion-paused"],
        /View \w+\.w replaces totals on every refresh, so a backfill cannot use it/,
      );
      yield* project.command("DROP VIEW w");
      yield* project.addMigration(
        "replace",
        "DROP VIEW counts;\nCREATE MATERIALIZED VIEW v " + query,
      );
      const plan = yield* project.exec(["migrate", "plan"]);
      yield* project.exec(["migrate", "apply", "--confirm", plan.confirmation]);
      yield* project.exec(
        ["backfill", "plan", "job"],
        /View v replaces totals on every refresh, so a backfill cannot use it/,
      );
    }),
  );

  // An external target may not allow databases without table UUIDs.
  if (!process.env.CLICKBOX_E2E_URL)
    it.effect("needs an Atomic database before any statement runs", () =>
      Effect.gen(function* () {
        const project = yield* emptyProject;
        const name = "cb_ordinary_" + crypto.randomUUID().replaceAll("-", "");
        const admin = yield* connect(project.url);
        yield* Effect.acquireRelease(
          Effect.promise(() =>
            admin.command({
              query: "CREATE DATABASE " + name + " ENGINE = Ordinary",
              clickhouse_settings: { allow_deprecated_database_ordinary: 1 },
            }),
          ),
          () =>
            Effect.promise(() =>
              admin.command({ query: "DROP DATABASE " + name }),
            ),
        );
        const target = new URL(project.url);
        target.pathname = "/" + name;
        yield* project.addMigration("all", [...tables, created()].join(";\n"));
        for (const command of ["plan", "apply"])
          yield* clickboxJson(
            ["migrate", command, project.migrations],
            target.href,
            /Atomic/,
            project.cwd,
          );
        expect(
          yield* project.rows(
            `SELECT name FROM system.tables WHERE database = '${name}'`,
          ),
        ).toEqual([]);
      }),
    );

  it.effect.skipIf(!createUsers)(
    "a missing grant is a rejection that can be repeated",
    () =>
      Effect.gen(function* () {
        const project = yield* managed;
        const user = yield* role(project.url, [
          `SELECT, INSERT, SHOW, CREATE VIEW, DROP VIEW ON ${project.database}.*`,
          "SELECT ON system.*",
          "SELECT, INSERT, CREATE TABLE, ALTER, SHOW ON clickbox.*",
          "CREATE DATABASE ON clickbox.*",
        ]);
        yield* project.addMigration("view", created());
        const exec = (args: string[], failure?: RegExp) =>
          clickboxJson(
            [...args, project.migrations],
            user.url,
            failure,
            project.cwd,
          );
        const { confirmation } = yield* exec(["migrate", "plan"]);
        const apply = ["migrate", "apply", "--confirm", confirmation];
        yield* exec(
          apply,
          /ClickHouse rejected this statement \(ACCESS_DENIED\)/,
        );
        yield* project.command(
          `GRANT CREATE TABLE, DROP TABLE ON ${project.database}.* TO ${user.name}`,
        );
        yield* exec(apply);
        expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
        // The user cannot be dropped while the view runs as them. Without SYNC,
        // that lasts until no query uses the view, such as one of another test
        // that reads system.tables.
        yield* project.command("DROP VIEW v SYNC");
      }),
  );
});
