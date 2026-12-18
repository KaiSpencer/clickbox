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
import { supported, typeOf } from "clickbox/sql";
import type { Catalog, Column } from "@clickbox/analyzer/catalog";

import { cursorScope, type CursorScope } from "./syntax.ts";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Location } from "vscode-languageserver/node.js";
import { Projects } from "@clickbox/analyzer/project";

function detail(type: string) {
  return supported(type) ? type + " → " + typeOf(type) : type;
}
function describe(column: Column) {
  return (
    detail(column.type) + (column.is_in_sorting_key ? " · sorting key" : "")
  );
}
type SymbolInfo = { detail: string; definition?: Location };
type Index = Map<string, Location>;
export interface Snapshot {
  tables: Catalog;
  definitions: Index;
}

// Build once per snapshot. Keep SQL analysis independent of source locations.
export const indexSchema = Effect.fn("SQL.indexSchema")(function* (
  config: string,
  directory: string,
  tables: Catalog,
) {
  const definitions: Index = new Map();
  const projects = yield* Projects;
  for (const step of projects.migrationSources(config)) {
    const uri = pathToFileURL(join(directory, step.path)).href;
    const doc = TextDocument.create(uri, "sql", 0, step.sql);
    // Tokens arrive in order. Decode each UTF-8 interval just once.
    const bytes = Buffer.from(step.sql);
    let offset = 0,
      character = 0;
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
  return { tables, definitions };
});

export const inspect = Effect.fn("SQL.inspect")(function* (
  doc: TextDocument,
  pos: Position,
  { tables, definitions }: Snapshot,
) {
  const scope = yield* cursorScope(doc, pos).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  if (!scope) return;
  const { word, range, kind } = scope;
  const visible = resolve(scope, { tables, definitions });
  const current = visible.get(word);
  const fields = kind === "table" ? tables.get(word) : undefined;
  const description = fields
    ? word +
      "\n" +
      Array.from(fields.values(), (c) => c.name + "  " + describe(c)).join("\n")
    : current?.detail;
  return {
    definition: current?.definition ?? null,
    hover: description
      ? { range, contents: { kind: MarkupKind.PlainText, value: description } }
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
function resolve(scope: CursorScope, { tables, definitions }: Snapshot) {
  const visible = new Map<string, SymbolInfo>();
  if (scope.kind === "table") {
    for (const table of tables.keys())
      visible.set(table, {
        detail: "Table",
        definition: definitions.get(table),
      });
  } else if (scope.kind === "parameter") {
    visible.set(scope.word, { detail: detail(scope.type) });
  } else {
    const fields = tables.get(scope.table);
    if (!fields) return visible;
    for (const field of fields.values()) {
      const key = scope.table + "." + field.name;
      visible.set(field.name, {
        detail: key + " · " + describe(field),
        definition: definitions.get(key),
      });
    }
    if (!scope.qualified)
      for (const [alias, origin] of scope.aliases) {
        const field = fields.get(origin.source);
        if (field)
          visible.set(alias, {
            detail:
              alias +
              " ← " +
              scope.table +
              "." +
              field.name +
              " · " +
              detail(field.type),
            definition: origin.definition,
          });
      }
  }
  return visible;
}
