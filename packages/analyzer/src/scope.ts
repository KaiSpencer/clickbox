import type { Catalog, Column } from "./catalog.ts";
import { editorTokens } from "@clickbox/core/lexer";
import { parseStatement, SqlSyntaxError } from "@clickbox/core/parser";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

// UTF-8 byte offsets, as the lexer and parser report them.
export interface Span {
  begin: number;
  end: number;
}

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
// `uncertain` means that ClickHouse may resolve the name to something else.
type Field = { column?: Column; definition?: Span; uncertain?: boolean };
type Fields = Map<string, Field>;
const doubted = (fields: Fields): Fields =>
  new Map(
    Array.from(fields, ([key, field]) => [key, { ...field, uncertain: true }]),
  );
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
function aliases(value: unknown, found = new Set<string>()) {
  if (!value || typeof value !== "object") return found;
  if ("type" in value && value.type === "Subquery") return found;
  if ("alias" in value && typeof value.alias === "string")
    found.add(value.alias);
  for (const child of Object.values(value)) aliases(child, found);
  return found;
}
function scopeAt(
  tree: unknown,
  marker: string,
  qualifier: string | undefined,
  tables: Catalog,
  declarations: Map<string, Span>,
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
    for (const item of query.with?.children ?? []) {
      const fields = visit(item.subquery.children[0], ctes);
      // `t(id, name)` renames the columns.
      ctes.set(item.name, "aliases" in item ? doubted(fields) : fields);
    }
    // The columns listed here for a CTE or subquery can be incomplete, so a
    // bare name in a join may belong to it.
    const joined = query.tables.children.length > 1;
    const derived = query.tables.children.some(
      ({ table_expression: { database_and_table_name: table } }) =>
        !table || ctes.has(table.name),
    );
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
    // An alias inside an expression hides a column too.
    const named = aliases(query);
    for (const [key, field] of bare)
      if (named.has(key) || (joined && derived))
        visible.set(key, { ...field, uncertain: true });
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
          uncertain: field?.uncertain,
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
    // Two columns of a join can end up with one name, in more ways than are
    // worth telling apart: `a.*`, REPLACE, aliases inside expressions.
    return joined ? doubted(output) : output;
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

export type CursorScope = { word: string; span: Span } & (
  | NonNullable<ReturnType<typeof scopeAt>>
  | { kind: "parameter"; type: string }
);

export const cursorScope = Effect.fn("SQL.cursorScope")(function* (
  sql: string,
  at: number,
  tables: Catalog,
) {
  const bytes = Buffer.from(sql);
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
  const span = { begin: start, end };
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
    if (type) return { kind: "parameter", word, span, type } as const;
  }
  if (highlight?.type !== "identifier") return;
  const shift = marker.length - (end - start);
  // Highlights describe the modified buffer. Translate once back to SQL
  // byte positions before resolving declaration locations.
  const declarations = new Map<string, Span>();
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

    declarations.set(key, { begin: h.begin - delta, end: h.end - delta });
  }
  const scope = scopeAt(tree, marker, qualifier, tables, declarations);
  if (scope) return { ...scope, word, span };
});
