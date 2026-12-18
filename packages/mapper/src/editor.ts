import { editorTokens } from "@clickbox/core/lexer";
import * as Effect from "effect/Effect";
import { typeOf, type Fields } from "clickbox/sql";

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
  { params, row }: { params: Fields; row: Fields },
) {
  // Only locate declarations after successful analysis. A missing span must
  // never invalidate the database's types or invent a location for SELECT *.
  const tokens = yield* editorTokens(sql).pipe(Effect.orElseSucceed(() => []));
  const inputs = new Map<string, Span>();
  const outputs = new Map<string, Span>();
  let selecting = true;
  for (const [i, token] of tokens.entries()) {
    if (!token.word) continue;
    const next = tokens[i + 1]?.text.toUpperCase();
    if (token.text.toUpperCase() === "FROM") selecting = false;
    if (tokens[i - 1]?.text === "{" && next === ":" && !inputs.has(token.text))
      inputs.set(token.text, token);
    if (selecting && (next === "," || next === "FROM"))
      outputs.set(token.text, token);
  }

  const mappings: Mapping[] = [];
  let text = 'import type { Query } from "clickbox";\n';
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
      append("/** ClickHouse " + type + " */\n");
      if (span)
        mappings.push([
          offset,
          Buffer.byteLength(property),
          span.begin,
          span.end - span.begin,
          alias,
          hover | definition | references | highlights,
        ]);
      append(property + ": " + typeOf(type) + ";\n");
    }
    append("};\n");
  }
  fields("Params", params, inputs);
  fields("Row", row, outputs);
  append("declare const query: Query<Params, Row>;\nexport default query;");
  return { extension: ".ts", text, mappings };
});
