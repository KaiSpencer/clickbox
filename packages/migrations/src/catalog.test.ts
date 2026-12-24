import { test } from "vitest";
import { expect, it } from "@effect/vitest";
import { DatabaseError } from "@clickbox/core";
import { Effect } from "effect";
import { innerUuid, returnedColumns } from "./catalog.ts";
import { fault } from "./changes.ts";

// DESCRIBE shows both names as "v\uFFFD". The key is what a query for the exact
// type of a column asks for.
const read = (
  types: Record<string, string>,
  type = "Enum8('\uFFFD' = 1)",
  names = ["v\udcff", "v\udcfe"],
) =>
  returnedColumns(
    {
      rows: (sql: string) => {
        if (sql.startsWith("DESCRIBE"))
          return Effect.succeed([{ name: "v\uFFFD", type }]);
        const found = Object.entries(types).find(([name]) =>
          sql.includes("`" + name + "`"),
        );
        return found
          ? Effect.succeed([{ type: `Array(Array(${found[1]}))` }])
          : Effect.fail(
              new DatabaseError({
                operation: "query",
                reason: "UNKNOWN_IDENTIFIER",
                cause: undefined,
              }),
            );
      },
    },
    "SELECT 1",
    names,
  );

it.effect("takes a type only from the column that it fits", () =>
  Effect.gen(function* () {
    expect(
      yield* read({ "v\\xFF": "String", "v\\xFE": "Enum8('\\xFD' = 1)" }),
    ).toEqual([["v\udcfe", "Enum8('\\xFD' = 1)"]]);
    expect(String(yield* Effect.flip(read({ "v\\xFF": "String" })))).toContain(
      "Cannot read the type of v\uFFFD",
    );
    expect(yield* read({})).toEqual([]);
  }),
);

it("shows a byte in an error as an escape", () => {
  expect(fault("t.a\udcff", "Not b\udcfe.")).toMatchObject({
    path: "t.a\\xFF",
    reason: "Not b\\xFE.",
  });
});

// The arrays in the query for the exact type change such types.
it.effect("uses the type of DESCRIBE if it is exact", () =>
  Effect.gen(function* () {
    const type = "Nested(a LowCardinality(String))";
    const other = "Array(Tuple(a String))";
    expect(yield* read({ "v\\xFE": other }, type)).toEqual([["v\udcfe", type]]);
    expect(
      yield* read({ "v\uFFFD": other, "v\uFFFD\uFFFD": other }, type, [
        "v\uFFFD\uFFFD",
        "v\uFFFD",
      ]),
    ).toEqual([["v\uFFFD", type]]);
    // Two that exist, and nothing tells them apart.
    expect(
      String(
        yield* Effect.flip(read({ "v\\xFF": other, "v\\xFE": other }, type)),
      ),
    ).toContain("Cannot read the type");
  }),
);

test("reads the internal table of a view, and not a name with the same text", () => {
  const [real, fake] = ["2", "1"].map((digit) =>
    "00000000-0000-0000-0000-000000000000".replaceAll("0", digit),
  );
  const text = `TO INNER UUID '${fake}'`;
  for (const name of [
    "d.v",
    `\`${text}\`.v`,
    `\`a\\\`${text}\`.v`,
    `\`b\\\\\`.\`${text}\``,
  ])
    expect(
      innerUuid(
        `CREATE MATERIALIZED VIEW ${name} UUID '${fake}' TO INNER UUID '${real}' (\`a\` Int8) ENGINE = MergeTree AS SELECT "${text}" FROM t`,
      ),
    ).toBe(real);
  expect(
    innerUuid(`CREATE MATERIALIZED VIEW \`${text}\` TO d AS SELECT 1`),
  ).toBe(undefined);
});
