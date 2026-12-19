import { editorTokens, projection } from "@clickbox/core/lexer";
import * as Effect from "effect/Effect";
import { resultType, typeOf, type Fields } from "clickbox/sql";

type Span = { begin: number; end: number };
// TypeScript 7.1 span map protocol. Alias segments deliberately exclude rename.
const alias = 2;
const hover = 1,
  definition = 8,
  references = 64,
  highlights = 128;
type Mapping = [number, number, number, number, number, number];

export const queryModule = Effect.fn("Mapper.queryModule")(function* (
  sql: string,
  {
    params,
    row,
    kind,
    dynamic,
  }: {
    dynamic?: boolean;
    params: Fields;
    row: Fields;
    kind: "command" | "query" | "insert";
  },
) {
  // Only locate declarations after successful analysis. A missing span must
  // never invalidate the database's types or invent a location for SELECT *.
  const tokens = yield* editorTokens(sql).pipe(Effect.orElseSucceed(() => []));
  const inputs = new Map<string, Span>();
  const { fields: outputs } = projection(tokens);
  for (const [i, token] of tokens.entries()) {
    if (!token.word) continue;
    const next = tokens[i + 1]?.text.toUpperCase();

    if (tokens[i - 1]?.text === "{" && next === ":" && !inputs.has(token.text))
      inputs.set(token.text, token);
  }

  const mappings: Mapping[] = [];
  const contract = { query: "Query", command: "Command", insert: "Insert" }[
    kind
  ];
  let text = `import type { ${contract} } from "clickbox";\n`;
  let offset = Buffer.byteLength(text);
  function append(value: string) {
    text += value;
    offset += Buffer.byteLength(value);
  }
  function fields(name: string, values: Fields, locations: Map<string, Span>) {
    append("export type " + name + " = {\n");
    for (const [key, type] of Object.entries(values)) {
      const span = locations.get(key);
      const property = JSON.stringify(key);
      append("/** ClickHouse " + type.replaceAll("*/", "* /") + " */\n");
      if (span)
        mappings.push([
          offset,
          Buffer.byteLength(property),
          span.begin,
          span.end - span.begin,
          alias,
          hover | definition | references | highlights,
        ]);
      append(
        property +
          ": " +
          (name === "Row" && kind === "query"
            ? resultType(type)
            : typeOf(type)) +
          ";\n",
      );
    }
    append("};\n");
  }
  if (kind === "insert") {
    const locations = new Map<string, Span>();
    const start = tokens.findIndex((t) => t.text === "(");
    for (const [i, key] of Object.keys(row).entries()) {
      const token = tokens[start + 1 + 2 * i];
      if (token) locations.set(key, token);
    }
    fields("Row", row, locations);
    append("declare const insert: Insert<Row>;\nexport default insert;");
  } else fields("Params", params, inputs);
  if (kind === "command")
    append("declare const command: Command<Params>;\nexport default command;");
  else if (kind === "query") {
    if (dynamic) append("export type Row = Record<string, unknown>;\n");
    else fields("Row", row, outputs);
    append("declare const query: Query<Params, Row>;\nexport default query;");
  }
  return { extension: ".ts", text, mappings };
});
