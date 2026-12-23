import { expect, it } from "@effect/vitest";
import { Database, DatabaseError } from "@clickbox/core";
import { Effect } from "effect";
import { computedOnInsert, mostBytes, rehearse } from "../src/rehearsal.ts";

const hash = (table: string) =>
  `(SELECT tuple(count(), sum(cityHash64(*))) FROM ${table})`;
// Runs the check with embedded ClickHouse, for a new table `t_new`.
const check = Effect.fn("Test.check")(function* (
  columns: string,
  rows: string,
  rest: string,
  { settings = "max_threads = 1", set = "" } = {},
) {
  const db = yield* Database;
  yield* db.command(`DROP TABLE IF EXISTS t`);
  yield* db.command(`CREATE TABLE t (${columns}) ENGINE=MergeTree ORDER BY ()`);
  yield* db.command(`INSERT INTO t ${rows}`);
  if (set) yield* db.command("SET " + set);
  return yield* rehearse(
    "t",
    yield* computedOnInsert(`CREATE TABLE t_new ${rest}`),
    "(SELECT * FROM t)",
    hash("t"),
    "byteSize(*)",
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
  it.effect("counts the bytes that only the new table stores", () =>
    Effect.gen(function* () {
      const db = yield* Database;
      const column = `day String DEFAULT '${"x".repeat(100)}'`;
      yield* db.command("DROP TABLE IF EXISTS u");
      yield* db.command("DROP TABLE IF EXISTS u_new");
      yield* db.command(
        "CREATE TABLE u (id UInt64) ENGINE=MergeTree ORDER BY id",
      );
      yield* db.command("INSERT INTO u SELECT number FROM numbers(300000)");
      yield* db.command("ALTER TABLE u ADD COLUMN " + column);
      const layout = `(id UInt64, ${column}) ENGINE = MergeTree ORDER BY (day, id)`;
      yield* db.command("CREATE TABLE u_new " + layout);
      yield* db.command("INSERT INTO u_new SELECT * FROM u");
      const definition = yield* computedOnInsert(
        "CREATE TABLE u_new " + layout,
      );
      const run = (most: number) =>
        rehearse(
          "u",
          definition,
          "(SELECT * FROM u)",
          hash("u"),
          "byteSize(*)",
          `max_bytes_to_read = ${most}`,
        );
      const last = (most: number) =>
        db.rows(
          `SELECT ${hash("u")} = ${hash("u_new")} AS ok SETTINGS max_bytes_to_read = ${most}`,
        );
      expect(yield* reason(last(20_000_000))).toMatch(/TOO_MANY_BYTES/);
      expect((yield* run(20_000_000)).refused).toMatch(
        /can be up to \d+ bytes.*only 20000000.*max_bytes_to_read\. Raise/,
      );
      yield* last(80_000_000);
      expect((yield* run(80_000_000)).refused).toBeUndefined();
    }),
  );
  it.effect("never expects a smaller read than ClickHouse needs", () =>
    Effect.gen(function* () {
      const db = yield* Database;
      yield* db.command("SET allow_suspicious_low_cardinality_types = 1");
      for (const [type, value] of [
        ["String", "'a'"],
        ["FixedString(3)", "'a'"],
        ["Nullable(UInt8)", "if(number % 2, NULL, 1)"],
        ["Array(LowCardinality(String))", "['a', toString(number)]"],
        ["Map(LowCardinality(String), String)", "map(toString(number), '')"],
        ["LowCardinality(String)", "toString(number)"],
        ["LowCardinality(UInt8)", "number"],
        ["LowCardinality(FixedString(1))", "'a'"],
      ] as const) {
        yield* db.command("DROP TABLE IF EXISTS s");
        yield* db.command(
          `CREATE TABLE s (c ${type}) ENGINE=MergeTree ORDER BY ()`,
        );
        yield* db.command(`INSERT INTO s SELECT ${value} FROM numbers(100000)`);
        const [row] = (yield* db.rows(
          `SELECT toString(intDiv(sum(${mostBytes([{ name: "c", type }])}) * 101, 100)) AS most FROM s`,
        )) as { most: string }[];
        // It fails if it reads more.
        yield* db.rows(
          `SELECT sum(ignore(*)) AS ok FROM s SETTINGS max_bytes_to_read = ${row!.most}`,
        );
      }
    }),
  );
  it.effect("does not depend on how ClickHouse writes values", () =>
    Effect.gen(function* () {
      const db = yield* Database;
      const settings = [
        "output_format_json_named_tuples_as_objects",
        "output_format_json_quote_64bit_integers",
      ];
      for (const value of [0, 1]) {
        const { refused } = yield* check(
          "id UInt8",
          "VALUES (1)",
          "(id UInt8, CONSTRAINT c CHECK id > 1) ENGINE = MergeTree ORDER BY id",
          { set: settings.map((name) => `${name} = ${value}`).join(", ") },
        );
        expect(refused).toMatch(/break CONSTRAINT c/);
      }
      for (const name of settings) yield* db.command(`SET ${name} = DEFAULT`);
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
