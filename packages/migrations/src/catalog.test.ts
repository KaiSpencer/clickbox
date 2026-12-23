import { expect, it } from "@effect/vitest";
import { DatabaseError } from "@clickbox/core";
import { Effect } from "effect";
import { returnedColumns } from "./catalog.ts";
import { fault } from "./changes.ts";

// DESCRIBE shows both names as "v\uFFFD". The key is what a query for the exact
// type of a column asks for.
const read = (types: Record<string, string>) =>
  returnedColumns(
    {
      rows: (sql: string) => {
        if (sql.startsWith("DESCRIBE"))
          return Effect.succeed([
            { name: "v\uFFFD", type: "Enum8('\uFFFD' = 1)" },
          ]);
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
    ["v\udcff", "v\udcfe"],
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
