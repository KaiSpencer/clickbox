import ts from "typescript";
import { createTwoslasher } from "twoslash/core";
import { lib, query } from "virtual:clickbox-inputs";

const twoslash = createTwoslasher({
  tsModule: ts,
  vfsRoot: "/",
  fsMap: new Map([["/lib.esnext.full.d.ts", lib]]),
  compilerOptions: {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    strict: true,
    types: [],
    skipLibCheck: true,
  },
  handbookOptions: { noErrorValidation: true },
});

// Keep the scanner and Twoslash offsets in the same UTF-16 document.
export function annotate({ code, declaration }) {
  const result = twoslash(code, "ts", {
    extraFiles: {
      "query.sql.ts": declaration.replace(/^import .*$/m, query),
      "client.d.ts":
        "declare const client: ClickHouseClient; type ClickHouseClient = unknown;",
    },
  });
  const hints = new Map(result.hovers.map((h) => [h.start, h.text]));
  const errors = new Map(result.errors.map((e) => [e.start, e.text]));
  const row = result.hovers.find((h) => h.text.startsWith("type Row ="));
  if (row)
    for (const [at, hint] of hints) {
      if (hint === "const rows: Row[]") hints.set(at, hint + "\n\n" + row.text);
    }
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    true,
    ts.LanguageVariant.Standard,
    code,
  );
  const tokens = [];
  const K = ts.SyntaxKind;
  for (let k = scanner.scan(); k !== K.EndOfFileToken; k = scanner.scan()) {
    const start = scanner.getTokenPos(),
      end = scanner.getTextPos(),
      word = scanner.getTokenText();
    let style;
    if (
      k === K.StringLiteral ||
      k === K.NumericLiteral ||
      k === K.BigIntLiteral ||
      ["bigint", "number", "boolean", "string", "true", "false"].includes(word)
    )
      style = "ty";
    else if (k >= K.FirstKeyword && k <= K.LastKeyword) style = "kw";
    else if (k === K.Identifier)
      style = /^\s*\(/.test(code.slice(end))
        ? "method"
        : /^[A-Z]/.test(word)
          ? "typename"
          : "identifier";
    if (style)
      tokens.push({
        start,
        end,
        style,
        hint: hints.get(start),
        error: errors.get(start),
      });
  }
  return tokens;
}
