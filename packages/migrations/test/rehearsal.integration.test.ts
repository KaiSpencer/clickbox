import { expect, it } from "@effect/vitest";
import { Database, DatabaseError } from "@clickbox/core";
import { Effect } from "effect";
import { computedOnInsert, rehearse } from "../src/rehearsal.ts";

const hash = (table: string) =>
  `(SELECT tuple(count(), sum(cityHash64(*))) FROM ${table})`;
// Runs the check with embedded ClickHouse, for a new table `t_new`.
const check = Effect.fn("Test.check")(function* (
  columns: string,
  rows: string,
  rest: string,
  { settings = "max_threads = 1", growth = 0n, limit = 0 } = {},
) {
  const db = yield* Database;
  yield* db.command(`DROP TABLE IF EXISTS t`);
  yield* db.command(`CREATE TABLE t (${columns}) ENGINE=MergeTree ORDER BY ()`);
  yield* db.command(`INSERT INTO t ${rows}`);
  if (limit) yield* db.command(`SET max_bytes_to_read = ${limit}`);
  return yield* rehearse(
    "t",
    yield* computedOnInsert(`CREATE TABLE t_new ${rest}`),
    "(SELECT * FROM t)",
    hash("t"),
    growth,
    settings,
  );
});

const reason = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (e) =>
    e instanceof DatabaseError ? String(e.reason) : String(e),
  );

it.layer(Database.chdb)("rehearsal", (it) => {
  // A server names the expression. Embedded ClickHouse reports its own error.
  const bad = /PARSE_TEXT/;
  it.effect("does not confuse columns with its own names", () =>
    Effect.gen(function* () {
      for (const name of [
        "broken",
        "partitions",
        "computed",
        "found",
        "_clickbox_partitions",
        "_clickbox_computed",
        "_clickbox__broken",
      ]) {
        const columns = `id UInt32, ${name} String`;
        const table = (key: string, more = "") =>
          `(${columns}${more}) ENGINE = MergeTree ORDER BY ${key}`;
        const rows = "VALUES (1, 'guest')";
        const error = yield* reason(
          check(columns, rows, table(`toUInt64(${name})`)),
        );
        expect(error, name).toMatch(bad);
        const { refused } = yield* check(
          columns,
          rows,
          table("id", `, CONSTRAINT c CHECK ${name} != 'guest'`),
        );
        expect(refused, name).toMatch(/break CONSTRAINT c/);
      }
    }),
  );
  it.effect("counts NULL as a partition", () =>
    Effect.gen(function* () {
      const settings = "max_partitions_to_read = 1";
      for (const [key, count] of [
        ["day", 2],
        ["(day, 1)", 2],
        ["tuple()", 1],
      ] as const) {
        const { refused } = yield* check(
          "day Nullable(UInt32)",
          "VALUES (NULL), (7)",
          `(day Nullable(UInt32)) ENGINE = MergeTree PARTITION BY ${key} ORDER BY ()`,
          { settings },
        );
        if (count === 1) expect(refused).toBeUndefined();
        else expect(refused).toMatch(/gets 2 partitions/);
      }
    }),
  );
  it.effect("reads as many bytes as the last check of the copy", () =>
    Effect.gen(function* () {
      const db = yield* Database;
      const columns = "id UInt64, wide String";
      const rows =
        "SELECT number, repeat(char(97 + number % 7), 100) FROM numbers(300000)";
      const limit = (most: number) => `max_bytes_to_read = ${most}`;
      const run = (most: number) =>
        Effect.result(
          check(columns, rows, `(${columns}) ENGINE = MergeTree ORDER BY id`, {
            settings: limit(most),
          }),
        );
      // Two reads of 35 MB. The key alone would need 2 MB more than one.
      const both = `SELECT ${hash("t")} = ${hash("t_new")} AS ok SETTINGS `;
      expect((yield* run(80_000_000))._tag).toBe("Success");
      yield* db.command(
        "CREATE TABLE t_new ENGINE=MergeTree ORDER BY () AS SELECT * FROM t",
      );
      yield* db.rows(both + limit(80_000_000));
      for (const failed of [
        yield* reason(db.rows(both + limit(50_000_000))),
        yield* reason(Effect.fromResult(yield* run(50_000_000))),
      ])
        expect(failed).toMatch(/TOO_MANY_BYTES/);
    }),
  );
  it.effect("leaves room for the larger values of the new table", () =>
    Effect.gen(function* () {
      const db = yield* Database;
      const wider = Effect.fn(function* (growth: bigint) {
        yield* db.command("SET max_bytes_to_read = 0");
        // Two reads of the old table have 16 MB, and one of each has 72 MB.
        return yield* check(
          "id UInt8",
          "SELECT 1 FROM numbers(8000000)",
          "(id UInt64) ENGINE = MergeTree ORDER BY id",
          { growth, limit: 40_000_000 },
        );
      });
      yield* wider(0n);
      expect(yield* reason(wider(8_000_000n * 7n))).toMatch(/TOO_MANY_BYTES/);
      yield* db.command("SET max_bytes_to_read = 0");
    }),
  );
  it.effect("computes a projection of one column", () =>
    Effect.gen(function* () {
      const error = yield* reason(
        check(
          "day String",
          "VALUES ('unknown')",
          "(day String, PROJECTION p (SELECT day ORDER BY toUInt64(day))) ENGINE = MergeTree ORDER BY ()",
        ),
      );
      expect(error).toMatch(bad);
    }),
  );
});
