import { expect } from "vitest";
import { Effect, FileSystem } from "effect";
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
  const start = (sql: string, args: string[], url: string, failure?: RegExp) =>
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
    refused: (sql: string, failure: RegExp, params = {}) =>
      start(sql, ["--params", JSON.stringify(params)], base.url, failure),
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

      yield* p.command("SYSTEM FLUSH LOGS");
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
    }).pipe(Effect.scoped),
  );
});
