import {
  editorTokens,
  projection,
  type EditorToken,
} from "@clickbox/core/lexer";
import {
  definition,
  resultType,
  supported,
  typeOf,
  type Fields,
} from "clickbox/sql";
import * as Effect from "effect/Effect";
import { TextDocument } from "vscode-languageserver-textdocument";
import {
  CodeActionKind,
  CompletionItemKind,
  DiagnosticSeverity,
  InlayHintKind,
  MarkupKind,
  TextEdit,
  type CodeAction,
  type Diagnostic,
  type Position,
  type Range,
  type InlayHint,
} from "vscode-languageserver/node.js";
import { parameterEnd, byteRange } from "./syntax.ts";
import { inspect, type Snapshot } from "./sql.ts";
import type { PerformanceNote } from "@clickbox/analyzer/performance";

function span(doc: TextDocument, t: EditorToken) {
  return byteRange(doc, t.begin, t.end);
}
function contains(doc: TextDocument, range: Range, pos: Position) {
  const offset = doc.offsetAt(pos);
  return (
    doc.offsetAt(range.start) <= offset && offset <= doc.offsetAt(range.end)
  );
}
function action(
  doc: TextDocument,
  title: string,
  range: Range,
  text: string,
  kind: string = CodeActionKind.QuickFix,
): CodeAction {
  return {
    title,
    kind,
    edit: {
      documentChanges: [
        {
          textDocument: { uri: doc.uri, version: doc.version },
          edits: [TextEdit.replace(range, text)],
        },
      ],
    },
  };
}

// Use the database's result, including computed columns. Never issue an
// extra DESCRIBE for an editor request.
export function resultInfo(
  doc: TextDocument,
  tokens: EditorToken[],
  row: Fields,
) {
  const { select, fields, star } = projection(tokens);
  const hints: InlayHint[] = [];
  const lines: string[] = [];
  for (const [key, type] of Object.entries(row)) {
    const ts = resultType(type);
    lines.push(
      "  " +
        (/^[a-z_]\w*$/i.test(key) ? key : JSON.stringify(key)) +
        ": " +
        ts +
        ";",
    );
    const t = fields.get(key);
    if (t)
      hints.push({
        position: span(doc, t).end,
        label: ": " + ts,
        kind: InlayHintKind.Type,
        tooltip: type,
      });
  }
  const selectRange = select && span(doc, select);
  const names = Object.keys(row);
  // Expand only a standalone, unqualified star. The actual header accounts
  // for materialized columns and preserves ClickHouse's column ordering.
  const index = star ? tokens.indexOf(star) : -1;
  const expand =
    star &&
    tokens[index - 1] === select &&
    tokens[index + 1]?.text.toUpperCase() === "FROM" &&
    !tokens.some((t) => t.text.toUpperCase() === "JOIN") &&
    names.every((n) => /^[a-z_]\w*$/i.test(n))
      ? span(doc, star)
      : undefined;
  return {
    hover: (position: Position) =>
      selectRange && contains(doc, selectRange, position)
        ? {
            range: selectRange,
            contents: {
              kind: MarkupKind.PlainText,
              value: ["type Row = {", ...lines, "}"].join("\n"),
            },
          }
        : null,
    hints: (range: Range) =>
      hints.filter((h) => contains(doc, range, h.position)),
    expand: (range: Range) =>
      expand &&
      (contains(doc, range, expand.start) ||
        contains(doc, expand, range.start) ||
        (selectRange && contains(doc, selectRange, range.start)))
        ? action(
            doc,
            "Expand SELECT *",
            expand,
            names.join(", "),
            CodeActionKind.RefactorRewrite,
          )
        : undefined,
  };
}

// Complete a local copy so the parser can resolve the left operand even
// before the parameter exists. Consume a matching auto-inserted brace.
export const parameterCompletion = Effect.fn("SQL.parameterCompletion")(
  function* (doc: TextDocument, pos: Position, snapshot: Snapshot) {
    const sql = doc.getText(),
      offset = doc.offsetAt(pos);
    const prefix = sql.slice(0, offset);
    const match = /\{(\w*)$/.exec(prefix);
    if (!match) return;
    const start = offset - match[1]!.length;
    const end = offset + Number(sql[offset] === "}");
    const patched = TextDocument.create(
      doc.uri,
      "sql",
      doc.version,
      sql.slice(0, start) + "clickboxParam:UInt64}" + sql.slice(end),
    );
    const tokens = yield* editorTokens(patched.getText());
    const begin = Buffer.byteLength(sql.slice(0, start - 1));
    const i = tokens.findIndex((t) => t.begin === begin && t.text === "{");
    const column = tokens[i - 2];
    if (!column?.word || tokens[i - 1]?.text !== "=") return;
    const ref = yield* inspect(patched, span(patched, column).start, snapshot);
    const type = ref?.current?.type;
    if (!type || !supported(type)) return;
    const key = column.text.replace(/_([a-z])/g, (_, letter: string) =>
      letter.toUpperCase(),
    );
    const label = key + ":" + definition(type).sql + "}";
    return {
      label,
      kind: CompletionItemKind.Variable,
      detail: column.text + " → " + typeOf(type),
      textEdit: TextEdit.replace(
        { start: doc.positionAt(start), end: doc.positionAt(end) },
        label,
      ),
    };
  },
);

export function performanceWarnings(
  doc: TextDocument,
  notes: readonly PerformanceNote[],
): Warning[] {
  const start = { line: 0, character: 0 };
  const newline = doc.getText().includes("\r\n") ? "\r\n" : "\n";
  return notes.map(({ code, message, span }) => ({
    diagnostic: {
      source: "clickbox",
      code,
      severity: DiagnosticSeverity.Information,
      range: byteRange(doc, span.begin, span.end),
      message,
    },
    fix: action(
      doc,
      "Ignore sorting key notes in this file",
      { start, end: start },
      "-- clickbox-ignore " + code + newline,
    ),
  }));
}

export interface Warning {
  diagnostic: Diagnostic;
  fix: CodeAction;
}
export const warnings = Effect.fn("SQL.warnings")(function* (
  doc: TextDocument,
  tokens: EditorToken[],
  snapshot: Snapshot,
) {
  const results: Warning[] = [];
  for (const [i, t] of tokens.entries()) {
    if (t.text !== "{" || tokens[i + 2]?.text !== ":") continue;
    const close = parameterEnd(tokens, i + 3);
    if (close <= i + 3) continue;
    const column =
      tokens[i - 1]?.text === "="
        ? tokens[i - 2]
        : tokens[close + 1]?.text === "="
          ? tokens[close + 3]?.text === "."
            ? tokens[close + 4]
            : tokens[close + 2]
          : undefined;
    const type = tokens[i + 3];
    if (!column?.word || !type?.word) continue;
    const ref = yield* inspect(doc, span(doc, column).start, snapshot);
    const columnType = ref?.current?.type;
    const range = byteRange(doc, type.begin, tokens[close - 1]!.end);
    const actual = doc.getText(range);
    if (!columnType || !supported(columnType)) continue;
    const expected = definition(columnType).sql;
    let replacement = expected;
    if (supported(actual)) {
      const wrappers = (name: string) => {
        let type = definition(name);
        const outer: string[] = [];
        while (type.kind === "Nullable" || type.kind === "LowCardinality") {
          outer.push(type.kind);
          type = type.children[0]!;
        }
        // Text and an Enum compare by name.
        const text = type.kind === "Enum" || type.kind === "String";
        return { outer, inner: type.sql, text };
      };
      const target = wrappers(expected),
        input = wrappers(actual);
      if (target.inner === input.inner || (target.text && input.text)) continue;
      replacement = input.outer.reduceRight(
        (inner, wrapper) => wrapper + "(" + inner + ")",
        target.inner,
      );
      if (!supported(replacement)) continue;
    }
    results.push({
      diagnostic: {
        source: "clickbox",
        code: "parameter-type",
        severity: DiagnosticSeverity.Warning,
        range,
        message:
          column.text +
          " is " +
          expected +
          ", but the parameter is " +
          actual +
          ".",
      },
      fix: action(
        doc,
        "Use " + replacement + " for " + tokens[i + 1]!.text,
        range,
        replacement,
      ),
    });
  }
  return results;
});

// One insertion, deletion, substitution or adjacent transposition.
function close(a: string, b: string) {
  if (Math.abs(a.length - b.length) > 1) return false;
  if (a.length < b.length) return close(b, a);
  let i = 0;
  while (i < b.length && a[i] === b[i]) i++;
  if (a.length !== b.length) return a.slice(i + 1) === b.slice(i);
  return (
    a.slice(i + 1) === b.slice(i + 1) ||
    (a[i] === b[i + 1] &&
      a[i + 1] === b[i] &&
      a.slice(i + 2) === b.slice(i + 2))
  );
}
export function fixes(
  doc: TextDocument,
  range: Range,
  issues: Warning[],
  info: ReturnType<typeof resultInfo> | undefined,
  ref: Effect.Success<ReturnType<typeof inspect>>,
) {
  const actions: CodeAction[] = [];
  for (const { diagnostic, fix } of issues)
    if (
      contains(doc, diagnostic.range, range.start) ||
      contains(doc, range, diagnostic.range.start)
    )
      actions.push(fix);
  const expand = info?.expand(range);
  if (expand) actions.push(expand);
  if (ref?.kind === "column" && !ref.current && ref.word.length >= 2) {
    for (const key of ref.visible.keys())
      if (/^[a-z_]\w*$/i.test(key) && close(ref.word, key))
        actions.push(action(doc, "Replace with " + key, ref.range, key));
  }
  return actions;
}
