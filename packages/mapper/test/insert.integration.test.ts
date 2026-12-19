import { Effect } from "effect";
import { expect, it } from "@effect/vitest";
import { queryModule } from "../src/editor.ts";

it.effect(
  "maps inferred row fields to the explicit column list using UTF-8 offsets",
  () =>
    Effect.gen(function* () {
      const sql =
        "/* 🪿 */ INSERT INTO events (name, /* id */ id)\nFORMAT RowBinaryWithNamesAndTypes";
      const { text, mappings } = yield* queryModule(sql, {
        kind: "insert",
        params: {},
        row: { name: "String", id: "UInt64" },
      });
      expect(text).toContain("Insert<Row>");
      expect(
        mappings.map(([offset, size, begin, length]) => [
          Buffer.from(text).toString("utf8", offset, offset + size),
          Buffer.from(sql).toString("utf8", begin, begin + length),
        ]),
      ).toEqual([
        ['"name"', "name"],
        ['"id"', "id"],
      ]);
    }),
);
