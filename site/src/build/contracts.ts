import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import ts from "typescript";

// Keep the editor's ambient declarations in lockstep with the public interfaces.
// Nested members and generic constraints must survive extraction.
export function declaration(name: string, path: string) {
  const file = ts.createSourceFile(
    path,
    readFileSync(path, "utf8"),
    ts.ScriptTarget.Latest,
  );
  const node = file.statements.find(
    (s) =>
      ts.isInterfaceDeclaration(s) &&
      s.name.text === name &&
      s.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
  );
  if (!node) throw Error(`Missing exported interface ${name} in ${path}`);
  return node.getText(file);
}
const entry = fileURLToPath(import.meta.resolve("clickbox"));
export const query = declaration("Query", entry);
export const contracts = [
  query,
  declaration("Command", entry),
  declaration(
    "Insert",
    fileURLToPath(new URL("./insert.ts", import.meta.resolve("clickbox"))),
  ),
].join("\n");
