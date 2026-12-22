import type { TextDocument } from "vscode-languageserver-textdocument";

export { parameterEnd } from "@clickbox/analyzer/scope";

export function byteRange(doc: TextDocument, start: number, end: number) {
  const bytes = Buffer.from(doc.getText());
  const position = (at: number) =>
    doc.positionAt(bytes.toString("utf8", 0, at).length);
  return { start: position(start), end: position(end) };
}
