import { editorTokens } from "@clickbox/core/lexer";
import { parseStatement, SqlSyntaxError } from "@clickbox/core/parser";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { TextDocument } from "vscode-languageserver-textdocument";
import type { Position, Range, Location } from "vscode-languageserver/node.js";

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
// Only accept one physical source in one SELECT. A nested scope must never
// accidentally borrow a surrounding table's fields.
const single = Schema.Struct({
  type: Schema.Literal("SelectWithUnionQuery"),
  list_of_selects: Schema.Struct({
    children: Schema.Tuple([
      Schema.Struct({
        type: Schema.Literal("SelectQuery"),
        select: Schema.Struct({ children: Schema.Array(projection) }),
        tables: Schema.Struct({
          children: Schema.Tuple([
            Schema.Struct({
              table_expression: Schema.Struct({
                database_and_table_name: name,
              }),
            }),
          ]),
        }),
      }),
    ]),
  }),
});
const isSingle = Schema.is(single);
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
  | { kind: "table" }
  | { kind: "parameter"; type: string }
  | {
      kind: "column";
      table: string;
      qualified: boolean;
      aliases: ReadonlyMap<string, { source: string; definition: Location }>;
    }
);

export const cursorScope = Effect.fn("SQL.cursorScope")(function* (
  doc: TextDocument,
  pos: Position,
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
    depth = 0,
    selects = 0;
  for (const [index, t] of tokens.entries()) {
    if (t.text === "(") depth++;
    if (t.text === ")") depth--;
    if (t.text === ";" && index !== tokens.length - 1) return;
    if (!t.word) continue;
    const keyword = t.text.toUpperCase();
    if (keyword === "SELECT" && ++selects > 1) return;
    if (keyword === "JOIN" || keyword === "UNION") return;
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
  if (!isSingle(tree)) return;
  const query = tree.list_of_selects.children[0];
  const source =
    query.tables.children[0].table_expression.database_and_table_name;
  const highlight = highlights?.find((h) => h.begin <= start && start < h.end);
  if (
    highlight?.type === "substitution" &&
    previous?.text === "{" &&
    tokens[i + 1]?.text === ":"
  ) {
    const type = tokens[i + 2]?.text;
    if (type) return { kind: "parameter", word, range, type } as const;
  }
  if (highlight?.type !== "identifier") return;
  if (source.name === marker && previous?.text.toUpperCase() === "FROM")
    return { kind: "table", word, range } as const;
  if (qualified && qualifier !== (source.alias ?? source.name)) return;
  const aliases = new Map<string, { source: string; definition: Location }>();
  const shift = marker.length - (end - start);
  // Highlights describe the modified buffer. Translate once back to SQL
  // byte positions before resolving declaration locations.
  const declarations = new Map<string, typeof range>();
  for (const h of highlights ?? []) {
    if (h.type !== "alias") continue;
    const delta = h.begin > start ? shift : 0;
    const key = bytes.toString("utf8", h.begin - delta, h.end - delta);
    if (!declarations.has(key))
      declarations.set(key, byteRange(doc, h.begin - delta, h.end - delta));
  }
  for (const item of query.select.children) {
    if (item.type !== "Identifier" || !item.alias || !item.name) continue;
    const field = item.name_parts?.at(-1) ?? item.name;
    if (
      field === marker ||
      (item.name_parts && item.name_parts[0] !== (source.alias ?? source.name))
    )
      continue;
    const span = declarations.get(item.alias);
    if (!span) continue;
    aliases.set(item.alias, {
      source: field,
      definition: { uri: doc.uri, range: span },
    });
  }
  return {
    kind: "column",
    word,
    range,
    table: source.name,
    qualified,
    aliases,
  } as const;
});
