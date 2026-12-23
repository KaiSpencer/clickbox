import { expect } from "vitest";
import { Effect, FileSystem } from "effect";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { cli, run } from "./fixtures.ts";
import { createUsers, emptyProject, role, serverTests } from "./server.ts";

type Output = {
  server: { host: string; database: string; version: string };
  tables: { name: string; engine: string; rows: number | null }[];
  reads: {
    table: string | null;
    projection: string | null;
    parts: { selected: number; total: number } | null;
    granules: { selected: number; total: number } | null;
    indexes: { type: string; condition?: string }[];
  }[];
};

const project = Effect.gen(function* () {
  const base = yield* emptyProject;
  const fs = yield* FileSystem.FileSystem;
  const file = join(base.dir, "query.sql");
  const start = (
    sql: string,
    args: string[],
    url: string,
    failure?: RegExp | RegExp[],
  ) =>
    fs
      .writeFileString(file, sql)
      .pipe(
        Effect.andThen(
          run(
            [process.execPath, cli, "explain", file, ...args],
            url,
            failure,
            base.cwd,
          ),
        ),
      );
  return {
    ...base,
    text: (sql: string, params = {}, url = base.url) =>
      start(sql, ["--params", JSON.stringify(params)], url).pipe(
        Effect.map((result) => result!.stdout),
      ),
    json: (sql: string, params = {}) =>
      start(sql, ["--json", "--params", JSON.stringify(params)], base.url).pipe(
        Effect.map((result) => JSON.parse(result!.stdout) as Output),
      ),
    refused: (sql: string, failure: RegExp | RegExp[], params = {}) =>
      start(sql, ["--params", JSON.stringify(params)], base.url, failure),
    status: (sql: string, env = {}) =>
      Effect.andThen(
        fs.writeFileString(file, sql),
        Effect.sync(() => {
          const { status, stdout } = spawnSync(
            process.execPath,
            [cli, "explain", "--json", file],
            {
              cwd: base.cwd,
              encoding: "utf8",
              env: { ...process.env, CLICKBOX_URL: base.url, ...env },
            },
          );
          return { status, output: JSON.parse(stdout) };
        }),
      ),
  };
});

serverTests("clickbox explain", (it) => {
  it.effect("measures a query without reading its tables", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.command(
        "CREATE TABLE events (workspace_id UInt64, name String, day Date) ENGINE=MergeTree PARTITION BY toYYYYMM(day) ORDER BY (workspace_id, name)",
      );
      // More rows than analysis may read, which explain has to allow.
      yield* p.command(
        "INSERT INTO events SELECT number % 100, toString(number % 7), toDate('2026-01-01') + number % 60 FROM numbers(1500000)",
      );
      yield* p.command("CREATE TABLE lookup (id UInt64) ENGINE=Memory");
      yield* p.command("INSERT INTO lookup VALUES (1)");

      const sql =
        "SELECT name FROM events WHERE workspace_id = {workspaceId:UInt64}";
      const found = yield* p.json(sql, { workspaceId: "42" });
      expect(found).toMatchObject({
        version: 1,
        server: { host: new URL(p.url).host, database: p.database },
        tables: [{ name: "events", engine: "MergeTree", rows: 1500000 }],
        reads: [{ table: "events", projection: null }],
      });
      const [read] = found.reads;
      expect(read!.granules!.selected).toBeGreaterThan(0);
      expect(read!.granules!.selected).toBeLessThan(read!.granules!.total / 10);
      expect(read!.indexes.at(-1)).toMatchObject({
        type: "PrimaryKey",
        condition: "(workspace_id in [42, 42])",
      });

      // A key that is not used, and a partition that is.
      const all = yield* p.text("SELECT 1 FROM events WHERE lower(name) = 'x'");
      expect(all).toMatch(/^events: (\d+) of \1 granules, .*1,500,000 rows/);
      expect(all).toContain("No index applies to this read");
      const [january] = (yield* p.json(
        "SELECT 1 FROM events WHERE day < {day:Date}",
        { day: "2026-02-01" },
      )).reads;
      expect(january!.parts!.selected).toBeLessThan(january!.parts!.total);

      // One line for each read, and one for a table without granules.
      const joined = yield* p.text(
        "WITH one AS (SELECT * FROM events WHERE workspace_id = 1) SELECT count() FROM one JOIN events AS e ON e.name = one.name JOIN lookup ON lookup.id = one.workspace_id",
      );
      expect(joined.match(/^events: /gm)).toHaveLength(2);
      expect(joined).toContain("lookup: a Memory table has no granules");

      yield* p.command("SYSTEM FLUSH LOGS query_log");
      const log = (yield* p.rows(
        `SELECT toUInt32(count()) AS queries, toUInt32(max(read_rows)) AS most FROM system.query_log WHERE type = 'QueryFinish' AND query LIKE 'EXPLAIN json%' AND has(databases, '${p.database}')`,
      )) as { queries: number; most: number }[];
      expect(log[0]!.queries).toBe(4);
      expect(log[0]!.most).toBeLessThan(10);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses whatever planning would run", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.command(
        "CREATE TABLE events (id UInt64) ENGINE=MergeTree ORDER BY id",
      );
      yield* p.command("INSERT INTO events SELECT number FROM numbers(10)");
      yield* p.command(
        "CREATE VIEW hidden AS SELECT * FROM events WHERE id IN (SELECT id FROM events)",
      );
      yield* p.refused(
        "SELECT * FROM events WHERE id IN (SELECT id FROM events)",
        /Cannot explain a subquery/,
      );
      yield* p.refused(
        "SELECT * FROM events WHERE id IN events",
        /Cannot explain IN with a table/,
      );
      yield* p.refused("SELECT * FROM hidden", /its engine is View/);
      yield* p.refused(
        "WITH a AS (SELECT * FROM hidden) SELECT * FROM a",
        /its engine is View/,
      );
      yield* p.refused(
        "SELECT * FROM events WHERE id = {id:UInt64}",
        /Missing a value for id/,
      );
      yield* p.refused(
        "SELECT * FROM events WHERE id = {id:UInt64}",
        /Expected UInt64 for id/,
        { id: "secret" },
      );
      yield* p.refused("SELECT * FROM missing", /Unknown table missing/);

      // An IN in a computed column would read the other table.
      yield* p.command(
        "CREATE TABLE computed (id UInt64, twice UInt64 ALIAS id * 2) ENGINE=MergeTree ORDER BY id",
      );
      yield* p.text("SELECT twice FROM computed");
      yield* p.command(
        "ALTER TABLE computed ADD COLUMN known UInt8 ALIAS id IN events",
      );
      yield* p.refused(
        "SELECT id FROM computed PREWHERE known",
        /planning could run the expression of its ALIAS column known/,
      );
      // A function can hide one too, also when it is called by name.
      yield* p.command(
        "CREATE TABLE known_ids (id UInt64) ENGINE=MergeTree ORDER BY id",
      );
      const name = "cb_fn_" + crypto.randomUUID().replaceAll("-", "");
      yield* Effect.acquireRelease(
        p.command(`CREATE FUNCTION ${name} AS x -> x IN known_ids`),
        () => Effect.orDie(p.command("DROP FUNCTION IF EXISTS " + name)),
      );
      for (const sql of [
        `SELECT * APPLY(${name}) FROM events`,
        `SELECT id FROM events WHERE arrayExists(${name}, [id])`,
      ])
        yield* p.refused(sql, /Function disabled during analysis/);
      yield* p.text("SELECT * APPLY(toString) FROM events");
      yield* p.refused(
        "WITH RECURSIVE w AS (SELECT id FROM events WHERE id = 1 UNION ALL SELECT id + 1 FROM w WHERE id < 3) SELECT * FROM w",
        /its plan contains \w*Recursive/,
      );
      // The server answered, so these are errors in the query.
      expect(
        yield* p.status("SELECT id FROM events WHERE id = intDiv(1, 0)"),
      ).toMatchObject({
        status: 1,
        output: { error: { code: "CB1002", message: "ILLEGAL_DIVISION" } },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("names the table of every read", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.command(
        "CREATE TABLE a (id UInt64, k UInt64, PROJECTION by_k (SELECT * ORDER BY k)) ENGINE=MergeTree ORDER BY id",
      );
      yield* p.command(
        "INSERT INTO a SELECT number, number * 7 % 100003 FROM numbers(100000)",
      );
      yield* p.command(
        "CREATE TABLE `other.t` (id UInt64) ENGINE=MergeTree ORDER BY id",
      );
      yield* p.command("INSERT INTO `other.t` VALUES (1)");
      const owners = (sql: string) =>
        p
          .json(sql)
          .pipe(
            Effect.map(({ tables, reads }) => [
              tables.map((t) => t.name),
              reads.map((r) => [r.table, r.projection]),
            ]),
          );
      expect(yield* owners("SELECT id FROM a WHERE k = 3")).toEqual([
        ["a"],
        [["a", "by_k"]],
      ]);
      const both =
        "SELECT id FROM a WHERE k = 3 UNION ALL SELECT id FROM `other.t`";
      expect(yield* owners(both)).toEqual([
        ["a", "`other.t`"],
        [
          ["a", "by_k"],
          ["`other.t`", null],
        ],
      ]);
      // The plan names only the projection, so now it could belong to either.
      yield* p.command(
        "ALTER TABLE `other.t` ADD PROJECTION by_k (SELECT * ORDER BY id)",
      );
      expect((yield* owners(both))[1]).toEqual([
        [null, "by_k"],
        ["`other.t`", null],
      ]);
      expect(
        yield* p.text(
          "SELECT id FROM a WHERE k = 3 UNION ALL SELECT count() FROM `other.t`",
        ),
      ).toContain("a: the plan does not name this table");
      yield* p.command(
        `ALTER TABLE a ADD PROJECTION \`${p.database}.other.t\` (SELECT * ORDER BY k)`,
      );
      yield* p.refused(both, /Cannot tell `other.t` and the projection/);

      // Engines and steps without granules, on every supported version.
      for (const engine of ["Memory", "Log", "TinyLog", "StripeLog"]) {
        yield* p.command(
          `CREATE TABLE t_${engine} (id UInt64) ENGINE=${engine}`,
        );
        yield* p.command(`INSERT INTO t_${engine} VALUES (1)`);
        expect(yield* p.text(`SELECT id FROM t_${engine}`)).toContain(
          `t_${engine}: a ${engine} table has no granules`,
        );
      }
      for (const sql of [
        "SELECT 1",
        "SELECT * FROM numbers(5)",
        "SELECT * FROM zeros(5)",
      ])
        expect(yield* p.text(sql)).toContain("The query reads no tables");
      for (const sql of [
        "SELECT count() FROM a",
        "SELECT * FROM a ORDER BY id LIMIT 3",
        "SELECT min(id), max(id) FROM a",
        "SELECT id FROM a WHERE 0",
      ])
        expect(yield* p.text(sql)).toMatch(/^a: /);
      // Which of the two is read depends on a server setting.
      yield* p.refused(
        "WITH t_Memory AS (SELECT id FROM a WHERE id = 1) SELECT * FROM t_Memory",
        /The WITH query t_Memory has the same name as a table/,
      );
      // Here the name can only mean the table, so this common form works.
      expect(
        yield* owners(
          "WITH a AS (SELECT id FROM a WHERE id = 1) SELECT * FROM a",
        ),
      ).toEqual([["a"], [["a", null]]]);
    }).pipe(Effect.scoped),
  );

  it.effect("checks samples like other values", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.command(
        "CREATE TABLE t (id UInt8, at DateTime64(3, 'UTC')) ENGINE=MergeTree ORDER BY id",
      );
      yield* p.command("INSERT INTO t VALUES (1, now64(3))");
      const sample = (type: string, value: string) =>
        p.status(`SELECT id FROM t WHERE id = toUInt8({v:${type}} IS NULL)`, {
          CLICKBOX_SAMPLES: JSON.stringify({ v: value }),
        });
      for (const [type, value] of [
        ["UInt8", "255"],
        ["Int64", "-5"],
        ["Float64", "1.5"],
        ["Bool", "true"],
        ["String", "it's"],
        ["Nullable(String)", "\\N"],
        ["Date", "2020-01-02"],
        ["DateTime", "2020-01-02 03:04:05"],
        ["DateTime64(3)", "2020-01-02 03:04:05"],
      ] as const)
        expect((yield* sample(type, value)).status, type).toBe(0);
      for (const value of ["1e-400", "0.99999999999999999"])
        expect((yield* sample("UInt8", value)).status, value).toBe(1);
      // ClickHouse itself would read this as 0.
      expect(yield* sample("UInt8", "256")).toMatchObject({
        status: 1,
        output: { error: { message: "Expected UInt8 for v" } },
      });
      expect(yield* sample("Array(UInt8)", "[1]")).toMatchObject({
        status: 1,
        output: { error: { message: expect.stringMatching(/^Pass v with/) } },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("binds values as an application does", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.command(
        "CREATE TABLE typed (id UInt64, kind Enum8('a' = 1, 'b' = 2), tags Array(String), pair Tuple(UInt64, String), counts Map(String, UInt64), at DateTime64(3, 'UTC')) ENGINE=MergeTree ORDER BY id",
      );
      yield* p.command(
        "INSERT INTO typed SELECT number, 'a', ['x'], (1, 'x'), map('k', 1), now64(3) FROM numbers(20000)",
      );
      const { reads } = yield* p.json(
        "SELECT id FROM typed WHERE id = {id:UInt64} AND kind = {kind:Enum('a', 'b')} AND tags = {tags:Array(String)} AND pair = {pair:Tuple(UInt64, String)} AND counts = {counts:Map(String, UInt64)} AND at > {at:DateTime64(3)}",
        {
          id: 5,
          kind: "a",
          tags: ["it's", "back\\slash"],
          pair: ["18446744073709551615", "it's"],
          counts: { k: 1 },
          at: "2020-01-01T00:00:00.000Z",
        },
      );
      expect(reads[0]!.indexes.at(-1)).toMatchObject({ type: "PrimaryKey" });
      expect(reads[0]!.indexes.at(-1)!.condition).toContain("id in [5, 5]");
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(!createUsers)("needs only SELECT on the tables", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.command(
        "CREATE TABLE events (id UInt64) ENGINE=MergeTree ORDER BY id",
      );
      yield* p.command("INSERT INTO events SELECT number FROM numbers(10)");
      const { url, password } = yield* role(p.url, [
        `SELECT ON ${p.database}.*`,
      ]);
      const output = yield* p.text(
        "SELECT * FROM events WHERE id = 1",
        {},
        url,
      );
      expect(output).toMatch(/^events: 1 of 1 granules, 1 of 1 parts/);
      expect(output).not.toContain(password);
      // A table that the account cannot see is not an error in the query.
      yield* p.command(
        "CREATE TABLE private (id UInt64) ENGINE=MergeTree ORDER BY id",
      );
      const narrow = yield* role(p.url, [`SELECT ON ${p.database}.events`]);
      expect(
        yield* p.status("SELECT id FROM private", {
          CLICKBOX_URL: narrow.url,
        }),
      ).toMatchObject({
        status: 2,
        output: { error: { code: "CB3002", message: "ACCESS_DENIED" } },
      });
    }).pipe(Effect.scoped),
  );
});
