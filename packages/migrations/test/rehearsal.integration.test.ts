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
  it.effect("refuses more partitions than an account can group", () =>
    Effect.gen(function* () {
      for (const most of [0, 1, 2, 3]) {
        const { refused } = yield* check(
          "day UInt32",
          "VALUES (1), (2), (2)",
          "(day UInt32) ENGINE = MergeTree PARTITION BY day ORDER BY ()",
          { settings: `max_rows_to_group_by = ${most}` },
        );
        if (most === 1)
          expect(refused).toMatch(
            /gets 2 partitions, .* only 1 at once, .* max_rows_to_group_by/,
          );
        else expect(refused).toBeUndefined();
      }
    }),
  );
  it.effect("computes sorting keys with a direction", () =>
    Effect.gen(function* () {
      const table = (key: string) =>
        `(a String, desc Int64) ENGINE = MergeTree ORDER BY ${key} SETTINGS allow_experimental_reverse_key = 1`;
      const run = (value: string, key: string) =>
        check("a String, desc Int64", `VALUES ('${value}', 1)`, table(key));
      for (const key of [
        "toUInt64(a) DESC",
        "(toUInt64(a) DESC)",
        "tuple(desc, toUInt64(a) DESC)",
        "(toUInt64(a) desc, desc DESC)",
        "(desc ASC, toUInt64(a) DESCENDING)",
        "((desc, toUInt64(a)) DESC)",
        // Here `desc` is a column.
        "(toUInt64(a) + desc)",
        "(desc, toUInt64(a) + desc DESC)",
        "toUInt64(a) AND desc",
        "greatest(toUInt64(a), desc) DESC",
      ]) {
        expect(yield* reason(run("guest", key)), key).toMatch(bad);
        expect(yield* run("7", key), key).toEqual({
          refused: undefined,
          skipped: [],
        });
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
