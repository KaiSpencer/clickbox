import type { Value } from "clickbox/sql";
import { expect } from "@effect/vitest";
import { Effect } from "effect";
import fc from "fast-check";
import { insert, query } from "clickbox";
import { compileBindings } from "@clickbox/analyzer/query";
import { decodeRows } from "../packages/clickbox/src/rows.ts";
import { database, serverTests } from "./server.ts";

const options = {
  seed: Number(process.env.CLICKBOX_PROPERTY_SEED ?? 20261219),
  numRuns: Number(process.env.CLICKBOX_PROPERTY_RUNS ?? 32),
};
if (
  !Number.isSafeInteger(options.seed) ||
  !Number.isSafeInteger(options.numRuns) ||
  options.numRuns < 1
)
  throw Error("Expected an integer property seed and positive run count");
const unsigned = fc.oneof(
  fc.constantFrom(0n, 2n ** 53n + 1n, 2n ** 64n - 1n),
  fc.bigInt({ min: 0n, max: 2n ** 64n - 1n }),
);
const text = fc
  .array(
    fc.constantFrom(
      "a",
      "'",
      "\\",
      "\n",
      "\t",
      "🪿",
      "{",
      "}",
      ":",
      "\r",
      "\0",
      "é",
      "0",
      " ",
    ),
    {
      maxLength: 12,
    },
  )
  .map((a) => a.join(""));
const decimal = fc
  .integer({ min: -999999999, max: 999999999 })
  .map(
    (n) =>
      (n < 0 ? "-" : "") +
      Math.floor(Math.abs(n) / 100) +
      "." +
      String(Math.abs(n) % 100).padStart(2, "0"),
  );
const small = { maxLength: 4 };
const row = fc.record({
  id: unsigned,
  label: text,
  amounts: fc.array(fc.option(decimal), small),
  pair: fc.tuple(fc.integer(), fc.option(unsigned)),
  entries: fc.array(
    fc.tuple(fc.constantFrom("a", "b"), fc.array(fc.option(unsigned), small)),
    small,
  ),
});
const fields = {
  id: "UInt64",
  label: "String",
  amounts: "Array(Nullable(Decimal(9,2)))",
  pair: "Tuple(Int32,Nullable(UInt64))",
  entries: "Map(String,Array(Nullable(UInt64)))",
};
const projection = Object.entries(fields)
  .map(([key, type]) => "{" + key + ":" + type + "} AS `" + key + "`")
  .join(", ");
const forms = [
  "SELECT " + projection,
  "WITH source AS (SELECT " + projection + ") SELECT * FROM source",
  "SELECT * FROM (SELECT /* {ignored:UInt8} */\n" + projection + ") AS src",
];
// Shrink the declaration as well as the payload. Only wrap scalars in
// Nullable, which ClickHouse disallows around arrays and maps.
const scalars: Record<string, fc.Arbitrary<Value>> = {
  UInt64: unsigned,
  Int64: fc.bigInt({ min: -(2n ** 63n), max: 2n ** 63n - 1n }),
  String: text,
  Int32: fc.integer(),
  "Decimal(9,2)": decimal,
  Bool: fc.boolean(),
  UUID: fc.uuid(),
  Date: fc.constantFrom("1970-01-01", "2000-02-29", "2149-06-06"),
};
const generated = fc
  .tuple(
    fc.constantFrom(...Object.keys(scalars)),
    fc.boolean(),
    fc.array(fc.constantFrom("Array", "Map", "Tuple"), { maxLength: 2 }),
  )
  .chain(([scalar, nullable, wrappers]) => {
    let type: string = scalar;
    let values = scalars[scalar]!;
    if (nullable) {
      type = "Nullable(" + type + ")";
      values = fc.option(values);
    }
    for (const wrapper of wrappers) {
      if (wrapper === "Array") {
        type = "Array(" + type + ")";
        values = fc.array(values, small);
      } else if (wrapper === "Map") {
        type = "Map(String," + type + ")";
        values = fc.array(fc.tuple(fc.constantFrom("x", "y"), values), small);
      } else {
        type = "Tuple(UInt8," + type + ")";
        values = fc.tuple(fc.integer({ min: 0, max: 255 }), values);
      }
    }
    return values.map((value) => ({ type, value }));
  });
serverTests("generated SQL", (it) => {
  it.effect("binds generated scalar and container types", () =>
    Effect.gen(function* () {
      const { client } = yield* database;
      yield* Effect.promise(() =>
        fc.assert(
          fc.asyncProperty(generated, async ({ type, value }) => {
            const params = { x: type };
            const compiled = compileBindings(
              "SELECT {x:" + type + "} AS x",
              params,
            );
            expect(
              await query({ compiled }, params).run(client, { x: value }),
            ).toStrictEqual([{ x: value }]);
          }),
          options,
        ),
      );
    }),
  );

  it.effect("round trips nested inserts and equivalent bound projections", () =>
    Effect.gen(function* () {
      const { client } = yield* database;
      const batch = insert("samples", Object.keys(fields));
      const columns = Object.entries(fields)
        .map(([k, v]) => k + " " + v)
        .join(", ");
      yield* Effect.promise(async () => {
        await client.command({
          query: "CREATE TABLE samples (" + columns + ") ENGINE=Memory",
        });
        await fc.assert(
          fc.asyncProperty(
            row,
            fc.constantFrom(...forms),
            async (value, sql) => {
              await client.command({ query: "TRUNCATE TABLE samples" });
              await batch.insert(client, [{ ...value }]);
              const read = query("SELECT * FROM samples", {});
              expect(await read.run(client, {})).toStrictEqual([{ ...value }]);
              const bound = query(
                { compiled: compileBindings(sql, fields) },
                fields,
              );
              expect(await bound.run(client, value)).toStrictEqual([
                { ...value },
              ]);
            },
          ),
          options,
        );
      });
    }),
  );
  it.effect(
    "decodes arbitrary chunk boundaries including split headers and UTF-8",
    () =>
      Effect.gen(function* () {
        const { client } = yield* database;
        yield* Effect.promise(async () => {
          const result = await client.exec({
            query:
              "SELECT number AS id, '🪿' AS label FROM numbers(3) ORDER BY number FORMAT RowBinaryWithNamesAndTypes",
          });
          const bytes = Buffer.concat(await Array.fromAsync(result.stream));
          await fc.assert(
            fc.asyncProperty(
              fc.array(fc.integer({ min: 1, max: 16 }), {
                minLength: 1,
                maxLength: 10,
              }),
              async (widths) => {
                async function* chunks() {
                  let step = 0;
                  for (let start = 0; start < bytes.length;) {
                    const end = start + widths[step++ % widths.length]!;
                    yield bytes.subarray(start, end);
                    start = end;
                  }
                }
                expect(
                  await Array.fromAsync(decodeRows(chunks())),
                ).toStrictEqual(
                  [0n, 1n, 2n].map((id) => ({ id, label: "🪿" })),
                );
              },
            ),
            { ...options, examples: [[[1]]] },
          );
        });
      }),
  );
});
