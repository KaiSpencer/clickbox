import { expect, it } from "@effect/vitest";
import { AnalysisEngine } from "@clickbox/core";
import { classifyMigration } from "@clickbox/core/lexer";
import { Effect } from "effect";
import { validateReplay } from "../src/validate.ts";
import { localAnalysis } from "../src/local.ts";

const fixture = Effect.fn("fixture")(function* (sql: string) {
  return {
    ...(yield* classifyMigration(sql)),
    sql,
    path: "001_fixture.sql",
    digest: "test",
  };
});

it.effect.each([
  "CREATE TABLE",
  "INSERT INTO",
  "INSERT INTO t VALUES (1,)",
  "INSERT INTO t VALUES (1), (1,2)",
  "INSERT INTO other.t VALUES (1)",
  "CREATE TABLE other.t (x String) ENGINE=Memory",
  "INSERT INTO _clickbox_migrations VALUES (1)",
  "CREATE TABLE t (x String) ENGINE=URL('https://example.invalid', CSV)",
  "CREATE TABLE t (x String DEFAULT file('/etc/hosts')) ENGINE=Memory",
  "CREATE TABLE t (d DateTime) ENGINE=MergeTree ORDER BY d TTL d + INTERVAL 1 DAY TO DISK 's3'",
  "CREATE TABLE t (x String) ENGINE=MergeTree ORDER BY x SETTINGS disk='s3'",
  "CREATE TABLE t (x String) ENGINE=Memory AS SELECT 'secret' AS x",
  "CREATE TABLE t (x UInt64) ENGINE=MergeTree ORDER BY x IN (SELECT 1)",
  "INSERT INTO t SELECT * FROM s3('https://example.invalid')",
  "INSERT INTO t VALUES (now())",
  "INSERT INTO FUNCTION file('sample.csv', CSV) VALUES (1)",
])("rejects unsupported automatic replay before execution: %s", (sql) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(validateReplay([yield* fixture(sql)]));
    expect(error).toMatchObject({
      _tag: "InvalidMigration",
      path: "001_fixture.sql",
    });
  }),
);

it.live(
  "preserves native nullable columns, tuple ordering and literal strings",
  () =>
    Effect.gen(function* () {
      const steps = [
        yield* fixture(
          "CREATE TABLE t (x Nullable(String)) ENGINE=MergeTree() ORDER BY tuple()",
        ),
        yield* fixture("INSERT INTO t (x) VALUES ('a; b'), (NULL)"),
      ];
      yield* Effect.gen(function* () {
        const engine = yield* AnalysisEngine;
        expect(
          yield* engine.rows(
            "SELECT x, toTypeName(x) AS kind FROM t ORDER BY x",
            {},
          ),
        ).toEqual([
          { x: "a; b", kind: "Nullable(String)" },
          { x: null, kind: "Nullable(String)" },
        ]);
      }).pipe(Effect.provide(localAnalysis(steps)));
    }),
);

it.live("replays a column addition and incremental view across batches", () =>
  Effect.gen(function* () {
    const steps = yield* Effect.forEach(
      [
        "CREATE TABLE source (id UInt32) ENGINE=MergeTree ORDER BY id",
        "ALTER TABLE source ADD COLUMN country String",
        "INSERT INTO source VALUES (1,'GB')",
        "CREATE TABLE totals (country String, n UInt64) ENGINE=Memory",
        "CREATE MATERIALIZED VIEW mv TO totals AS SELECT country, count() AS n FROM source GROUP BY country",
        "INSERT INTO source VALUES (2,'GB'),(3,'GB')",
        "INSERT INTO source VALUES (4,'GB')",
      ],
      (sql, i) =>
        Effect.map(fixture(sql), (step) => ({ ...step, path: String(i) })),
    );
    const rows = yield* Effect.flatMap(AnalysisEngine, (db) =>
      db.rows(
        "SELECT country, toUInt32(sum(n)) AS total FROM totals GROUP BY country",
        {},
      ),
    ).pipe(Effect.provide(localAnalysis(steps)));
    expect(rows).toEqual([{ country: "GB", total: 3 }]);
  }),
);

it.effect.each([
  "ALTER TABLE t ADD COLUMN x String, DROP COLUMN secret",
  "ALTER TABLE t ADD COLUMN x String DEFAULT currentUser()",
  "CREATE MATERIALIZED VIEW mv TO totals AS SELECT x FROM other.events",
  "CREATE MATERIALIZED VIEW mv TO totals AS SELECT x FROM file('foo')",
  "CREATE MATERIALIZED VIEW mv TO totals AS SELECT x FROM _clickbox_migrations",
])("blocks unsupported DDL before local execution: %s", (sql) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(validateReplay([yield* fixture(sql)]));
    expect(error._tag).toBe("InvalidMigration");
  }),
);

it.live(
  "preserves replacement versions in local replay without changing production SQL",
  () =>
    Effect.gen(function* () {
      const ddl =
        "CREATE TABLE t (id UInt32, version UInt32, value String) ENGINE=ReplicatedReplacingMergeTree('/clickhouse/t/{shard}', '{replica}', version) ORDER BY id";
      const steps = yield* Effect.forEach(
        [ddl, "INSERT INTO t VALUES (1,2,'new'),(1,1,'old')"],
        (sql, i) =>
          Effect.map(fixture(sql), (s) => ({ ...s, path: String(i) })),
      );
      const rows = yield* Effect.flatMap(AnalysisEngine, (db) =>
        db.rows("SELECT value FROM t FINAL", {}),
      ).pipe(Effect.provide(localAnalysis(steps)));
      expect(rows).toEqual([{ value: "new" }]);
      expect(steps[0]!.sql).toBe(ddl);
      expect((yield* Effect.flip(validateReplay(steps)))._tag).toBe(
        "InvalidMigration",
      );
    }),
);

it.live("replays nested native columns without relaxing SQL admission", () =>
  Effect.gen(function* () {
    const steps = [
      yield* fixture(
        `CREATE TABLE t (id UUID, active Bool, score Float32, label LowCardinality(Nullable(String)), day Date, historic Date32, created DateTime, received DateTime64(9, 'UTC'), data Array(Tuple(amount Nullable(Decimal(38, 9)), tags Map(String, UInt64)))) ENGINE=Memory`,
      ),
    ];
    const columns = yield* Effect.flatMap(AnalysisEngine, (db) =>
      db.rows("DESCRIBE TABLE t", {}),
    ).pipe(Effect.provide(localAnalysis(steps)));
    expect(columns).toHaveLength(9);
    expect(columns.at(-1)).toMatchObject({
      name: "data",
      type: expect.stringContaining("Nullable(Decimal(38, 9))"),
    });
  }),
);

it.effect.each([
  "UInt8",
  "Int32",
  "String",
  "Float64",
  "UInt32 DEFAULT 4294967296",
])("refuses handwritten unsafe MODIFY %s", (type) =>
  Effect.gen(function* () {
    const initial = yield* fixture(
      "CREATE TABLE t (id UInt32, v UInt16) ENGINE=MergeTree ORDER BY id",
    );
    const edit = yield* fixture("ALTER TABLE t MODIFY COLUMN v " + type);
    expect(yield* Effect.flip(validateReplay([initial, edit]))).toMatchObject({
      _tag: "InvalidMigration",
    });
  }),
);
it.effect.each([
  "DROP TABLE t SYNC",
  "RENAME TABLE t TO u, v TO w",
  "ALTER TABLE t MODIFY COLUMN v UInt32, DROP COLUMN id",
  "DROP TABLE db.t",
])("rejects unsupported DDL %s", (sql) =>
  Effect.gen(function* () {
    yield* Effect.flip(classifyMigration(sql));
  }),
);
it.effect.each(["UInt8 NULL", "UInt8 DEFAULT 1"])(
  "blocks widening with another change to %s",
  (type) =>
    Effect.gen(function* () {
      const initial = yield* fixture(
        "CREATE TABLE t (id UInt32, v " +
          type +
          ") ENGINE=MergeTree ORDER BY id",
      );
      const edit = yield* fixture(
        "ALTER TABLE t MODIFY COLUMN v UInt16 DEFAULT 9",
      );
      yield* Effect.flip(validateReplay([initial, edit]));
    }),
);

it.effect("preserves the original type across idempotent CREATE and ADD", () =>
  Effect.gen(function* () {
    const steps = yield* Effect.forEach(
      [
        "CREATE TABLE t (id UInt32,v UInt32) ENGINE=MergeTree ORDER BY id",
        "CREATE TABLE IF NOT EXISTS t (id UInt32,v UInt8) ENGINE=MergeTree ORDER BY id",
        "ALTER TABLE t ADD COLUMN IF NOT EXISTS v UInt8",
      ],
      (sql) => fixture(sql),
    );
    yield* validateReplay(steps);
    yield* Effect.flip(
      validateReplay([
        ...steps,
        yield* fixture("ALTER TABLE t MODIFY COLUMN v UInt16"),
      ]),
    );
  }),
);
