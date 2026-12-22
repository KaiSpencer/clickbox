import { isDeepStrictEqual } from "node:util";
import { Parser } from "@clickbox/core/wasm";
import { editorTokens, hasComments } from "@clickbox/core/lexer";
import { parseSql } from "@clickbox/core/parser";
import * as Effect from "effect/Effect";
import { TextDocument } from "vscode-languageserver-textdocument";
import {
  CompletionItemKind,
  MarkupKind,
  TextEdit,
  type Position,
} from "vscode-languageserver/node.js";
import { supportsResult, resultType } from "clickbox/sql";
import type { Catalog, Column } from "@clickbox/analyzer/catalog";
import type { Keys } from "@clickbox/analyzer/performance";

import { cursorScope, type CursorScope } from "@clickbox/analyzer/scope";
import { byteRange } from "./syntax.ts";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Location } from "vscode-languageserver/node.js";
import { Projects } from "@clickbox/analyzer/project";

function detail(type: string) {
  return supportsResult(type) ? type + " → " + resultType(type) : type;
}
function describe(column: Column) {
  return (
    detail(column.type) + (column.is_in_sorting_key ? " · sorting key" : "")
  );
}
type SymbolInfo = {
  type?: string;
  table?: string;
  sorted?: boolean;
  detail: string;
  definition?: Location;
};
type Index = Map<string, Location>;
export interface Snapshot {
  tables: Catalog;
  definitions: Index;
  keys: Keys;
}

// Build once per snapshot. Keep SQL analysis independent of source locations.
export const indexSchema = Effect.fn("SQL.indexSchema")(function* (
  config: string,
  directory: string,
  tables: Catalog,
  keys: Keys,
) {
  const definitions: Index = new Map();
  const projects = yield* Projects;
  for (const step of projects.migrationSources(config)) {
    const uri = pathToFileURL(join(directory, step.path)).href;
    const doc = TextDocument.create(uri, "sql", 0, step.prefix + step.sql);
    // Tokens arrive in order. Decode each UTF-8 interval just once.
    const bytes = Buffer.from(step.sql);
    let offset = 0,
      character = step.prefix.length;
    function position(at: number) {
      character += bytes.toString("utf8", offset, at).length;
      offset = at;
      return doc.positionAt(character);
    }
    const range = (token: { begin: number; end: number }) => ({
      start: position(token.begin),
      end: position(token.end),
    });
    const tokens = yield* editorTokens(step.sql);
    const open = tokens.findIndex((t) => t.text === "(");
    const name = tokens[open - 1];
    if (!name?.word) continue;
    definitions.set(name.text, { uri, range: range(name) });
    let depth = 0;
    for (let i = open; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token.text === "(") depth++;
      if (token.text === ")" && --depth === 0) break;
      if (
        depth === 1 &&
        token.word &&
        ["(", ","].includes(tokens[i - 1]?.text ?? "")
      )
        definitions.set(name.text + "." + token.text, {
          uri,
          range: range(token),
        });
    }
  }
  return { tables, definitions, keys };
});

export const inspect = Effect.fn("SQL.inspect")(function* (
  doc: TextDocument,
  pos: Position,
  snapshot: Snapshot,
) {
  const { tables, keys } = snapshot;
  const at = Buffer.byteLength(doc.getText().slice(0, doc.offsetAt(pos)));
  const scope = yield* cursorScope(doc.getText(), at, tables).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  if (!scope) return;
  const { word, kind } = scope;
  const range = byteRange(doc, scope.span.begin, scope.span.end);
  const visible = resolve(doc, scope, snapshot);
  const current = visible.get(word);
  const fields = kind === "table" ? tables.get(word) : undefined;
  const description = fields
    ? word +
      "\n" +
      Array.from(fields.values(), (c) => c.name + "  " + describe(c)).join("\n")
    : current?.detail;
  // Its order decides which filters can use the key.
  const key = keys.get(
    fields ? word : current?.sorted ? current.table! : "",
  )?.sorting;
  return {
    kind,
    word,
    range,
    visible,
    current,
    definition: current?.definition ?? null,
    hover: description
      ? {
          range,
          contents: {
            kind: MarkupKind.PlainText,
            value: description + (key ? "\nSorting key: " + key : ""),
          },
        }
      : null,
    completions: () =>
      kind === "parameter"
        ? []
        : Array.from(visible)
            .filter(([label]) => /^[a-z_]\w*$/i.test(label))
            .map(([label, info]) => ({
              label,
              kind:
                kind === "table"
                  ? CompletionItemKind.Class
                  : CompletionItemKind.Field,
              detail: info.detail,
              textEdit: TextEdit.replace(range, label),
            })),
  };
});

export const format = Effect.fn("SQL.format")(function* (doc: TextDocument) {
  const sql = doc.getText();
  if (yield* hasComments(sql)) return [];
  const tree = yield* parseSql(sql);
  if (
    typeof tree !== "object" ||
    !("type" in tree) ||
    tree.type !== "SelectWithUnionQuery"
  )
    return [];
  const formatted = Parser.format(sql).sql;
  if (!formatted) return [];
  const suffix =
    (sql.trimEnd().endsWith(";") ? ";" : "") + (sql.endsWith("\n") ? "\n" : "");
  const result = (formatted.trimEnd().replace(/;$/, "") + suffix).replaceAll(
    "\n",
    sql.includes("\r\n") ? "\r\n" : "\n",
  );
  // A formatter change must preserve the parsed statement.
  if (!isDeepStrictEqual(tree, Parser.parse(result).ast)) return [];
  return sql === result
    ? []
    : [
        TextEdit.replace(
          { start: doc.positionAt(0), end: doc.positionAt(sql.length) },
          result,
        ),
      ];
});

// The same visible symbols drive the completion details, hover and location.
// A qualified reference bypasses output aliases, even with a name collision.
function resolve(
  doc: TextDocument,
  scope: CursorScope,
  { tables, definitions }: Snapshot,
) {
  const visible = new Map<string, SymbolInfo>();
  if (scope.kind === "table") {
    for (const table of tables.keys())
      visible.set(table, {
        detail: "Table",
        definition: definitions.get(table),
      });
    for (const key of scope.ctes.keys())
      visible.set(key, { detail: "Common table expression" });
  } else if (scope.kind === "parameter") {
    visible.set(scope.word, { detail: detail(scope.type) });
  } else {
    for (const [key, { column, definition }] of scope.fields) {
      const path = column && column.table + "." + column.name;
      visible.set(key, {
        type: column?.type,
        table: column?.table,
        sorted: !!column?.is_in_sorting_key,
        detail: column ? path + " · " + describe(column) : "Computed column",
        definition: definition
          ? {
              uri: doc.uri,
              range: byteRange(doc, definition.begin, definition.end),
            }
          : path
            ? definitions.get(path)
            : undefined,
      });
    }
  }
  return visible;
}
