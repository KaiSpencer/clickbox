import type { Catalog, Column } from "@clickbox/analyzer/catalog";
import { editorTokens } from "@clickbox/core/lexer";
import { parseStatement, SqlSyntaxError } from "@clickbox/core/parser";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { TextDocument } from "vscode-languageserver-textdocument";
import type { Position, Range, Location } from "vscode-languageserver/node.js";

export function parameterEnd(
  tokens: readonly { text: string }[],
  start: number,
) {
  for (let i = start; i < tokens.length; i++) {
    const token = tokens[i]!.text;
    if (token === "}") return i;
    if (token === "{" || token === ";") break;
  }
  return -1;
}

export function byteRange(doc: TextDocument, start: number, end: number) {
  const bytes = Buffer.from(doc.getText());
  const position = (at: number) =>
    doc.positionAt(bytes.toString("utf8", 0, at).length);
  return { start: position(start), end: position(end) };
}

const name = Schema.Struct({
  name: Schema.String,
  alias: Schema.optional(Schema.String),
});
const projection = Schema.Struct({
  type: Schema.String,
  name: Schema.optional(Schema.String),
  alias: Schema.optional(Schema.String),
  name_parts: Schema.optional(Schema.Array(Schema.String)),
});
const subquery = Schema.Struct({
  children: Schema.Tuple([Schema.Unknown]),
  alias: Schema.optional(Schema.String),
});
const single = Schema.Struct({
  type: Schema.Literal("SelectWithUnionQuery"),
  list_of_selects: Schema.Struct({
    children: Schema.Tuple([
      Schema.Struct({
        type: Schema.Literal("SelectQuery"),
        with: Schema.optional(
          Schema.Struct({
            children: Schema.Array(
              Schema.Struct({ name: Schema.String, subquery }),
            ),
          }),
        ),
        select: Schema.Struct({ children: Schema.Array(projection) }),
        tables: Schema.Struct({
          children: Schema.Array(
            Schema.Struct({
              table_expression: Schema.Struct({
                database_and_table_name: Schema.optional(name),
                subquery: Schema.optional(subquery),
              }),
            }),
          ),
        }),
      }),
    ]),
  }),
});
const isSingle = Schema.is(single);
type Field = { column?: Column; definition?: Location };
type Fields = Map<string, Field>;
// Keep the qualifier namespace separate. Ambiguous bare names are omitted.
function unqualified(sources: Map<string, Fields>) {
  const fields: Fields = new Map(),
    seen = new Set<string>();
  for (const source of sources.values())
    for (const [key, field] of source) {
      if (seen.has(key)) fields.delete(key);
      else fields.set(key, field);
      seen.add(key);
    }
  return fields;
}
// Nested SELECTs own their identifiers. Do not inherit a parent relation
// when the inner qualifier could not be resolved.
function references(value: unknown, marker: string): boolean {
  if (!value || typeof value !== "object") return false;
  if ("type" in value) {
    if (value.type === "Subquery") return false;
    if (
      value.type === "Identifier" &&
      "name" in value &&
      typeof value.name === "string"
    )
      return value.name.split(".").includes(marker);
  }
  return Object.values(value).some((child) => references(child, marker));
}
function scopeAt(
  tree: unknown,
  marker: string,
  qualifier: string | undefined,
  tables: Catalog,
  declarations: Map<string, Location>,
) {
  let scope:
    | { kind: "table"; ctes: Map<string, Fields> }
    | { kind: "column"; fields: Fields }
    | undefined;
  function visit(tree: unknown, inherited: Map<string, Fields>): Fields {
    const output: Fields = new Map();
    if (!isSingle(tree)) return output;
    const query = tree.list_of_selects.children[0];
    const ctes = new Map(inherited);
    for (const item of query.with?.children ?? [])
      ctes.set(item.name, visit(item.subquery.children[0], ctes));
    const sources = new Map<string, Fields>();
    for (const { table_expression: source } of query.tables.children) {
      const table = source.database_and_table_name;
      if (table) {
        if (table.name === marker) scope = { kind: "table", ctes };
        const fields =
          ctes.get(table.name) ??
          new Map(
            Array.from(tables.get(table.name) ?? [], ([key, column]) => [
              key,
              { column },
            ]),
          );
        sources.set(table.alias ?? table.name, fields);
      } else if (source.subquery?.alias)
        sources.set(
          source.subquery.alias,
          visit(source.subquery.children[0], ctes),
        );
    }
    if ([...sources.values()].some((fields) => !fields.size)) return output;
    const bare = unqualified(sources);
    const visible = new Map(bare);
    for (const item of query.select.children) {
      if (item.type === "Asterisk") {
        for (const [key, field] of bare) output.set(key, field);
        continue;
      }
      const key = item.name_parts?.at(-1) ?? item.name;
      if (key === marker) continue;
      const source = item.name_parts ? sources.get(item.name_parts[0]!) : bare;
      const field =
        item.type === "Identifier" && key ? source?.get(key) : undefined;
      if (item.alias) {
        const alias = {
          column: field?.column,
          definition: declarations.get(item.alias),
        };
        visible.set(item.alias, alias);
        output.set(item.alias, alias);
      } else if (field && key) output.set(key, field);
    }
    // A nested visit may already have claimed the marker.
    if (!scope && references(query, marker)) {
      const fields = qualifier ? sources.get(qualifier) : visible;
      if (fields) scope = { kind: "column", fields };
    }
    return output;
  }
  visit(tree, new Map());
  return scope;
}
const clauses = new Set([
  "WHERE",
  "PREWHERE",
  "ORDER",
  "GROUP",
  "HAVING",
  "LIMIT",
  "QUALIFY",
]);

export type CursorScope = { word: string; range: Range } & (
  | NonNullable<ReturnType<typeof scopeAt>>
  | { kind: "parameter"; type: string }
);

export const cursorScope = Effect.fn("SQL.cursorScope")(function* (
  doc: TextDocument,
  pos: Position,
  tables: Catalog,
) {
  const sql = doc.getText(),
    bytes = Buffer.from(sql);
  const at = Buffer.byteLength(sql.slice(0, doc.offsetAt(pos)));
  const tokens = yield* editorTokens(sql);
  const index = tokens.findIndex(
    (t) => t.end >= at && (t.end > at || t.word || t.number),
  );
  const i = index < 0 ? tokens.length : index;
  const token = tokens[i];
  const hit = token && token.begin <= at ? token : undefined;
  if (hit?.number || (hit && !hit.word && hit.begin < at)) return;
  const start = hit?.word ? hit.begin : at,
    end = hit?.word ? hit.end : at;
  const word = bytes.toString("utf8", start, end);
  const range = byteRange(doc, start, end);
  const previous = tokens[i - 1];
  const qualified = previous?.text === ".";
  const qualifier = qualified ? tokens[i - 2]?.text : undefined;
  let marker = "__clickbox_cursor";
  while (sql.includes(marker)) marker += "_";
  const prefix = bytes.toString("utf8", 0, start) + marker;
  let boundary: number | undefined,
    depth = 0;
  for (const [index, t] of tokens.entries()) {
    if (t.text === "(") depth++;
    if (t.text === ")") depth--;
    if (t.text === ";" && index !== tokens.length - 1) return;
    if (!t.word) continue;
    const keyword = t.text.toUpperCase();

    if (keyword === "UNION") return;
    if (!depth && t.begin > start && clauses.has(keyword)) boundary ??= t.begin;
  }
  // Retry once, only at a later top-level clause boundary. Never send
  // recovered SQL to the database or use it to suppress real diagnostics.
  const parse = (until: number) =>
    parseStatement(prefix + bytes.toString("utf8", end, until));
  const { tree, highlights } = yield* parse(bytes.length).pipe(
    Effect.catch((error) =>
      error instanceof SqlSyntaxError && boundary !== undefined
        ? parse(boundary)
        : Effect.fail(error),
    ),
  );
  const highlight = highlights?.find((h) => h.begin <= start && start < h.end);
  if (
    highlight?.type === "substitution" &&
    previous?.text === "{" &&
    tokens[i + 1]?.text === ":"
  ) {
    const close = parameterEnd(tokens, i + 2);
    const type =
      close > i + 2
        ? bytes.toString("utf8", tokens[i + 2]!.begin, tokens[close - 1]!.end)
        : undefined;
    if (type) return { kind: "parameter", word, range, type } as const;
  }
  if (highlight?.type !== "identifier") return;
  const shift = marker.length - (end - start);
  // Highlights describe the modified buffer. Translate once back to SQL
  // byte positions before resolving declaration locations.
  const declarations = new Map<string, Location>();
  const seen = new Set<string>();
  for (const h of highlights ?? []) {
    if (h.type !== "alias") continue;
    const delta = h.begin > start ? shift : 0;
    const key = bytes.toString("utf8", h.begin - delta, h.end - delta);
    // Repeated alias spellings in separate scopes cannot be located
    // unambiguously from parser highlights alone.
    if (seen.has(key)) {
      declarations.delete(key);
      continue;
    }
    seen.add(key);

    declarations.set(key, {
      uri: doc.uri,
      range: byteRange(doc, h.begin - delta, h.end - delta),
    });
  }
  const scope = scopeAt(tree, marker, qualifier, tables, declarations);
  if (scope) return { ...scope, word, range };
});
