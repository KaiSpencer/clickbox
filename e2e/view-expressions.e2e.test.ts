import { join } from "node:path";
import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { classifyMigration } from "@clickbox/core/lexer";
import { viewParts } from "@clickbox/migrations/definition";
import { views } from "../packages/migrations/test/statements/index.ts";
import { before268, emptyProject, fixture, serverTests } from "./server.ts";

serverTests("View expressions", (it) => {
  it.effect("real materialized views apply without drift", () =>
    Effect.gen(function* () {
      yield* Effect.forEach(
        yield* views,
        ({ file, sql }) =>
          Effect.gen(function* () {
            const project = yield* emptyProject;
            yield* project.addMigration(
              "views",
              // The fixture ends the last statement itself.
              sql.join("\n").replace(/;\s*$/, ""),
            );
            yield* project.exec(["migrate", "apply"]);
            const { changes } = yield* project.exec(["schema", "diff"]);
            expect({ file, changes }).toEqual({ file, changes: [] });
          }),
        { concurrency: 3 },
      );
    }),
  );

  it.effect("real queries are the same after MODIFY QUERY", () =>
    Effect.gen(function* () {
      yield* Effect.forEach(
        yield* views,
        ({ file, sql }) =>
          Effect.gen(function* () {
            const project = yield* emptyProject;
            const created: string[] = [];
            const queries: string[] = [];
            for (const [i, statement] of sql.entries()) {
              const step = {
                ...(yield* classifyMigration(statement)),
                sql: statement,
                path: String(i),
                digest: "",
              };
              const parts =
                step.kind === "view" ? yield* viewParts(statement) : undefined;
              created.push(statement.replace(/;\s*$/, ""));
              if (parts)
                queries.push(
                  `ALTER TABLE ${step.target} MODIFY QUERY ${parts.select}`,
                );
            }
            yield* project.addMigration("views", created.join(";\n"));
            yield* project.addMigration("queries", queries.join(";\n"));
            const { confirmation } = yield* project.exec(["migrate", "plan"]);
            yield* project.exec([
              "migrate",
              "apply",
              "--confirm",
              confirmation,
            ]);
            const { changes } = yield* project.exec(["schema", "diff"]);
            expect({ file, changes }).toEqual({ file, changes: [] });
          }),
        { concurrency: 3 },
      );
    }),
  );

  it.effect("tables that a view joins cannot lose a column it reads", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration(
        "initial",
        [
          "CREATE TABLE events (id UInt32, user UInt32) ENGINE = MergeTree ORDER BY id",
          "CREATE TABLE users (id UInt32, country String, note String) ENGINE = MergeTree ORDER BY id",
          "CREATE TABLE totals (country String, n UInt64) ENGINE = SummingMergeTree ORDER BY country",
          "CREATE MATERIALIZED VIEW IF NOT EXISTS totals_mv TO totals AS WITH known AS (SELECT id, country FROM users WHERE country != '') SELECT k.country AS country, count() AS n FROM events AS e INNER JOIN known AS k ON k.id = e.user GROUP BY country",
        ].join(";\n"),
      );
      yield* project.exec(["migrate", "apply"]);
      yield* project.command("INSERT INTO users VALUES (1, 'NZ', '')");
      yield* project.command("INSERT INTO events VALUES (1, 1), (2, 1)");
      yield* project.addMigration("note", "ALTER TABLE users DROP COLUMN note");
      const planned = yield* project.exec(["migrate", "plan"]);
      yield* project.exec([
        "migrate",
        "apply",
        "--confirm",
        planned.confirmation,
      ]);
      yield* project.command("INSERT INTO events VALUES (3, 1)");
      expect(
        yield* project.rows(
          "SELECT country, toUInt32(sum(n)) AS n FROM totals GROUP BY country",
        ),
      ).toEqual([{ country: "NZ", n: 3 }]);
      // ClickHouse would accept this and then refuse every insert into events.
      yield* project.addMigration(
        "rename",
        "ALTER TABLE users RENAME COLUMN country TO region",
      );
      yield* project.exec(["migrate", "plan"], /totals_mv/);
    }),
  );

  it.effect("plan warns about a view comment that older servers reject", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration(
        "initial",
        "CREATE TABLE a (id UInt32) ENGINE = MergeTree ORDER BY id;\nCREATE TABLE b (id UInt32) ENGINE = MergeTree ORDER BY id;\nCREATE MATERIALIZED VIEW v TO b AS SELECT id FROM a COMMENT 'copy';\nCREATE VIEW w AS SELECT id FROM a COMMENT 'plain'",
      );
      const [server] = yield* project.rows("SELECT version() AS version");
      const old = before268((server as { version: string }).version);
      const plan = yield* project.exec(["migrate", "plan"]);
      expect(
        plan.statements.map((s: { warning?: string }) => s.warning),
      ).toEqual([
        undefined,
        undefined,
        ...Array(2).fill(
          old
            ? expect.stringMatching(/It needs a view's COMMENT before AS\.$/)
            : undefined,
        ),
      ]);
    }),
  );

  it.effect("IF NOT EXISTS does not adopt a view that is already there", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration(
        "initial",
        "CREATE TABLE a (id UInt32) ENGINE = MergeTree ORDER BY id;\nCREATE TABLE b (id UInt32) ENGINE = MergeTree ORDER BY id",
      );
      yield* project.exec(["migrate", "apply"]);
      yield* project.command(
        "CREATE MATERIALIZED VIEW v TO b AS SELECT id FROM a WHERE id > 100",
      );
      yield* project.addMigration(
        "view",
        "CREATE MATERIALIZED VIEW IF NOT EXISTS v TO b AS SELECT id FROM a",
      );
      yield* project.exec(["migrate", "apply"], /\bv\b/);
      yield* project.command("DROP VIEW v SYNC");
    }),
  );

  it.effect("no command creates a view that cannot write", () =>
    Effect.gen(function* () {
      const project = yield* fixture;
      const { fs, dir, migrations } = project;
      const tables = project.rows(
        "SELECT name FROM system.tables WHERE database = currentDatabase()",
      );
      const s =
        "CREATE TABLE s (id UInt32, arr Array(UInt32)) ENGINE = MergeTree ORDER BY id";
      const d = "CREATE TABLE d (id UInt32) ENGINE = MergeTree ORDER BY id";
      const v = "CREATE MATERIALIZED VIEW v TO d AS SELECT arr AS id FROM s";
      const refused = /View v returns id as Array\(UInt32\)/;
      for (const [name, sql] of Object.entries({ s, d, v }))
        yield* project.file(`schema/${name}.sql`, sql + ";\n");
      yield* project.exec(["migrate", "generate", "bad"], refused);
      yield* project.exec(["schema", "push"], refused);
      yield* fs.remove(join(dir, "schema"), { recursive: true });
      yield* project.addMigration("initial", [s, d, v].join(";\n"));
      yield* project.exec(["migrate", "check"], refused);
      yield* project.exec(["migrate", "plan"], refused);
      yield* project.exec(["migrate", "apply"], refused);
      // The seed would reach the view before the last statement drops it.
      yield* project.addMigration(
        "seed",
        "INSERT INTO s (id) VALUES (1);\nDROP VIEW v",
      );
      const seeded = /migration\.sql#00000001/;
      yield* project.exec(["migrate", "check"], seeded);
      yield* project.exec(["migrate", "plan"], seeded);
      // A project without an ID has a journal of its own.
      const legacy = join(migrations, "20260101000000_legacy");
      yield* fs.remove(migrations, { recursive: true });
      yield* fs.makeDirectory(legacy, { recursive: true });
      for (const [i, sql] of [s, d, v].entries())
        yield* fs.writeFileString(
          join(legacy, `00${i + 1}_step.sql`),
          sql + ";\n",
        );
      yield* project.exec(["migrate", "apply"], refused);
      expect(
        (yield* tables).filter((t) => /"(s|d|v)"/.test(JSON.stringify(t))),
      ).toEqual([]);
    }),
  );

  it.effect("a project without an ID gets the same view checks", () =>
    Effect.gen(function* () {
      const { fs, migrations, ...project } = yield* emptyProject;
      let count = 0;
      const step = (sql: string) =>
        Effect.gen(function* () {
          const dir = join(migrations, `2026010100000${count++}_step`);
          yield* fs.makeDirectory(dir, { recursive: true });
          yield* fs.writeFileString(join(dir, "001_step.sql"), sql + ";\n");
          return dir;
        });
      yield* fs.remove(migrations, { recursive: true, force: true });
      yield* step("CREATE TABLE s (id UInt32) ENGINE = MergeTree ORDER BY id");
      yield* step("CREATE TABLE d (id UInt32) ENGINE = MergeTree ORDER BY id");
      yield* step(
        "CREATE MATERIALIZED VIEW v TO d AS SELECT intDiv(10, id) AS id FROM s",
      );
      yield* project.exec(["migrate", "apply"]);
      const seed = yield* step("INSERT INTO s VALUES (0)");
      yield* project.exec(["migrate", "apply"], /Schema replay failed/);
      expect(yield* project.rows("SELECT id FROM s")).toEqual([]);
      yield* fs.remove(seed, { recursive: true });
      yield* project.command(
        "CREATE MATERIALIZED VIEW other TO d AS SELECT id FROM s",
      );
      yield* step(
        "CREATE MATERIALIZED VIEW IF NOT EXISTS other TO d AS SELECT id + 10 AS id FROM s",
      );
      yield* project.exec(
        ["migrate", "apply"],
        /Existing unmanaged object other/,
      );
      yield* project.command("DROP VIEW other SYNC");
      yield* project.exec(["migrate", "apply"]);
    }),
  );

  it.effect("migrate check refuses to write into an external table", () =>
    Effect.gen(function* () {
      const { fs, dir, ...project } = yield* emptyProject;
      yield* fs.remove(join(dir, "schema"), { recursive: true });
      yield* fs.makeDirectory(join(dir, "external"));
      yield* project.file(
        "external/d.sql",
        "CREATE TABLE d (id UInt32) ENGINE = MergeTree ORDER BY id;\n",
      );
      yield* project.addMigration(
        "initial",
        "CREATE TABLE s (id UInt32) ENGINE = MergeTree ORDER BY id;\nCREATE MATERIALIZED VIEW v TO d AS SELECT id FROM s",
      );
      yield* project.exec(
        ["migrate", "check"],
        /Cannot write to an external table/,
      );
    }),
  );
});
