import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { join } from "node:path";
import { query } from "clickbox";
import { database, emptyProject, serverTests } from "./server.ts";

const table = (type: string, more = "") =>
  `CREATE TABLE t (id UInt32, j ${type}${more}) ENGINE = MergeTree ORDER BY id`;
const every =
  "json(SKIP z.y, b.c UInt32, SKIP REGEXP '^x''y', max_dynamic_types=4, `a.b` LowCardinality(String), t Tuple(x Int8, y JSON(max_dynamic_paths=1)), max_dynamic_paths=8)";

serverTests("JSON type parameters", (it) => {
  it.effect("tables, added columns and views apply without drift", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration(
        "initial",
        [
          table(
            every,
            ", n Nullable(JSON(max_dynamic_paths=2)), l Array(JSON(SKIP a)), d JSON(a UInt8) DEFAULT '{\"a\":1}'::JSON(a UInt8)",
          ),
          // 1024 and 32 are the defaults, so ClickHouse does not write them.
          "CREATE TABLE d (c UInt32, copy JSON(max_dynamic_paths=1024, max_dynamic_types=32)) ENGINE = MergeTree ORDER BY c",
          "CREATE MATERIALIZED VIEW v TO d AS SELECT j.b.c AS c, '{\"q\":1}'::JSON AS copy FROM t",
        ].join(";\n"),
      );
      yield* project.exec(["migrate", "apply"]);
      yield* project.addMigration(
        "column",
        "ALTER TABLE t ADD COLUMN k JSON(max_dynamic_paths = 3, n UInt8) CODEC(ZSTD(1)) AFTER id, ADD COLUMN z String",
      );
      yield* project.exec(["migrate", "apply"]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
      yield* project.command(
        `INSERT INTO t (id, j) SELECT 1, '{"a":{"b":"x"},"b":{"c":7},"z":{"y":1,"x":2}}'`,
      );
      expect(
        yield* project.rows("SELECT toString(j) AS j, toString(d) AS d FROM t"),
      ).toEqual([
        {
          j: '{"a":{"b":"x"},"b":{"c":7},"t":{"x":0,"y":{}},"z":{"x":2}}',
          d: '{"a":1}',
        },
      ]);
      expect(yield* project.rows("SELECT c FROM d")).toEqual([{ c: 7 }]);
      // A path of the column that is dropped can have the name of another one.
      yield* project.addMigration("drop", "ALTER TABLE t DROP COLUMN z");
      const plan = yield* project.exec(["migrate", "plan"]);
      yield* project.exec(["migrate", "apply", "--confirm", plan.confirmation]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
    }),
  );

  // ClickHouse deletes the values of a new SKIP, and cannot read a column with
  // a value that does not fit a new type.
  it.effect.each([
    ["JSON(max_dynamic_paths = 8)", "JSON(max_dynamic_paths = 8, SKIP a)"],
    ["JSON(max_dynamic_paths = 8)", "JSON(max_dynamic_paths = 8, a UInt8)"],
    ["JSON(max_dynamic_paths = 8)", "JSON(max_dynamic_paths = 9)"],
    ["JSON(a UInt8)", "JSON"],
    ["JSON", "JSON(SKIP a)"],
  ] as const)("%s cannot change to %s", ([before, after]) =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration("initial", table(before));
      yield* project.exec(["migrate", "apply"]);
      yield* project.command(`INSERT INTO t SELECT 1, '{"a":7}'`);
      yield* project.addMigration(
        "change",
        "ALTER TABLE t MODIFY COLUMN j " + after,
      );
      for (const command of ["check", "plan", "apply"])
        yield* project.exec(["migrate", command], /MODIFY COLUMN|j: /);
      expect(yield* project.rows("SELECT toInt32(j.a) AS a FROM t")).toEqual([
        { a: 7 },
      ]);
    }),
  );

  it.effect("generate creates a column and refuses to change its type", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.fs.remove(join(project.dir, "schema/events.sql"));
      const schema = (sql: string) => project.file("schema/t.sql", sql + ";\n");
      yield* schema(table("JSON(max_dynamic_paths = 8, a UInt8)"));
      yield* project.exec(["migrate", "generate", "initial"]);
      yield* project.exec(["migrate", "apply"]);
      // The same type in another order.
      yield* schema(table("JSON(a UInt8, max_dynamic_paths = 8)"));
      const same = yield* project.exec(["migrate", "generate", "same"]);
      expect(same.sql).toEqual([]);
      yield* schema(table("JSON(max_dynamic_paths = 8, a UInt8, SKIP b)"));
      yield* project.exec(
        ["migrate", "generate", "changed"],
        /t\.j: Type changes require/,
      );
    }),
  );

  it.effect("an existing table is adopted with its parameters", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.fs.remove(join(project.dir, "schema"), {
        recursive: true,
      });
      yield* project.command(table(every));
      yield* project.exec(["migrate", "adopt"]);
      yield* project.exec(["migrate", "adopt", "--apply"]);
      expect(
        yield* project.fs.readFileString(join(project.dir, "schema/t.sql")),
      ).toContain("SKIP REGEXP '^x\\'y'");
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
      yield* project.command("ALTER TABLE t MODIFY COLUMN j JSON");
      yield* project.exec(["schema", "diff"], /"change":"changed"/);
    }),
  );

  // Limits and SKIP must not change what the server sends for the column.
  it.effect.each([
    "JSON(max_dynamic_paths = 1)",
    "JSON(max_dynamic_types = 1, max_dynamic_paths = 0, SKIP `e`)",
    "JSON(SKIP REGEXP '^e')",
  ])("a query returns %s like plain JSON", (type) =>
    Effect.gen(function* () {
      const { client } = yield* database;
      const read = (type: string, value: string) =>
        Effect.tryPromise(() =>
          query(
            `SELECT '${value}'::${type} AS j, [j] AS list, 'end' AS last`,
            {},
          ).run(client, {}),
        );
      const value = '{"a":"x","b":300,"c":{"d":[1,2]}';
      const skips = type.includes("SKIP");
      expect(yield* read(type, value + ',"e":1.5}')).toEqual(
        yield* read("JSON", value + (skips ? "}" : ',"e":1.5}')),
      );
    }),
  );
});
