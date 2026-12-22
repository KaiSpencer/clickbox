import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { parseSql } from "@clickbox/core/parser";

const table = (columns: string) =>
  `CREATE TABLE t (${columns}) ENGINE = MergeTree ORDER BY tuple()`;
const columns = (tree: unknown) =>
  (
    tree as {
      columns_list: {
        columns: { children: { name: string; data_type: unknown }[] };
      };
    }
  ).columns_list.columns.children;
const typeOf = (type: string) =>
  Effect.map(
    parseSql(table("j " + type)),
    (tree) => columns(tree)[0]!.data_type,
  );

const argument = (value: object) => ({ type: "ObjectTypeArgument", ...value });
const json = (...children: object[]) => ({
  type: "DataType",
  name: "JSON",
  arguments: { type: "ExpressionList", children },
});
const limit = (name: string, value: number) =>
  argument({
    parameter: {
      type: "Function",
      name: "equals",
      is_operator: true,
      arguments: {
        type: "ExpressionList",
        children: [
          { type: "Identifier", name },
          { type: "Literal", value: { field_type: "UInt64", value } },
        ],
      },
    },
  });
const path = (name: string, data_type: object) =>
  argument({
    path_with_type: { type: "ObjectTypedPathArgument", path: name, data_type },
  });
const skip = (name: string) =>
  argument({ skip_path: { type: "Identifier", name } });
const scalar = (name: string) => ({ type: "DataType", name });

it.effect.each<readonly [string, object]>([
  ["JSON(max_dynamic_paths=8)", json(limit("max_dynamic_paths", 8))],
  [
    "JSON(a.b UInt32, `c.d` String, `skip` String, distinct.select Date)",
    json(
      path("a.b", scalar("UInt32")),
      path("c.d", scalar("String")),
      path("skip", scalar("String")),
      path("distinct.select", scalar("Date")),
    ),
  ],
  [
    "JSON(SKIP a.b, skip `ü,)`, SKIP REGEXP '^x''y,(', SKIP `regexp`)",
    json(
      skip("a.b"),
      skip("ü,)"),
      argument({
        skip_path_regexp: {
          type: "Literal",
          value: { field_type: "String", value: "^x'y,(" },
        },
      }),
      skip("regexp"),
    ),
  ],
  // The type of a path can be another JSON type.
  [
    "JSON(a JSON(b JSON(max_dynamic_types = 1)), SKIP c)",
    json(
      path("a", json(path("b", json(limit("max_dynamic_types", 1))))),
      skip("c"),
    ),
  ],
  [
    "Array(JSON(SKIP a))",
    {
      type: "DataType",
      name: "Array",
      arguments: { type: "ExpressionList", children: [json(skip("a"))] },
    },
  ],
])("%s keeps its arguments in the tree", ([type, expected]) =>
  Effect.gen(function* () {
    expect(yield* typeOf(type)).toEqual(expected);
  }),
);

it.effect("the rest of the statement parses as without the arguments", () =>
  Effect.gen(function* () {
    const sql = (type: string) =>
      table(
        `\`é\` String COMMENT 'JSON(SKIP a)', j ${type} CODEC(ZSTD(1)), J000 UInt8, k ${type}, INDEX i lower(\`é\`) TYPE minmax`,
      );
    const tree = yield* parseSql(sql("JSON(SKIP a)"));
    for (const column of columns(tree))
      if (["j", "k"].includes(column.name)) {
        expect(column.data_type).toEqual(json(skip("a")));
        column.data_type = scalar("JSON");
      }
    expect(tree).toEqual(yield* parseSql(sql("JSON")));
  }),
);

it.effect("a cast beside a column keeps its type as text", () =>
  Effect.gen(function* () {
    const tree = yield* parseSql(
      table(
        "a String DEFAULT toString('{}'::JSON(SKIP b)), j JSON(SKIP a) DEFAULT '{}'::JSON(SKIP a)",
      ),
    );
    expect(columns(tree)[1]!.data_type).toEqual(json(skip("a")));
    expect(JSON.stringify(tree)).toContain('"value":"JSON(SKIP b)"');
    expect(JSON.stringify(tree)).not.toContain("J000");
  }),
);

it.effect("many types in one statement keep their own arguments", () =>
  Effect.gen(function* () {
    const names = Array.from({ length: 120 }, (_, i) => "p" + i);
    const tree = yield* parseSql(
      table(names.map((n) => `${n} JSON(SKIP ${n})`).join(", ")),
    );
    for (const column of columns(tree))
      expect(column.data_type).toEqual(json(skip(column.name)));
  }),
);

it.effect("invalid arguments are still a syntax error", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(parseSql(table("j JSON(SKIP)")));
    expect(error.message).toContain("Syntax error");
  }),
);
