import assert from "node:assert/strict";
import { isBuiltin } from "node:module";

const forbidden =
  /(?:^|[/\\'"\s])(?:effect|@effect|@clickbox|clickbox-cli|chdb|@chdb|@clickhouse\/(?:lexer|wasm-parser)|typescript|tsrs|@tsrs|rolldown)(?:[/\\'"@]|$)/;

export function checkRuntime(value: string, source: string) {
  assert(!forbidden.test(value), "Unexpected Promise dependency in " + source);
}

export function checkBundle(
  chunks: readonly {
    moduleIds: string[];
    imports: string[];
    dynamicImports: string[];
    fileName: string;
  }[],
) {
  const outputs = new Set(chunks.map((chunk) => chunk.fileName));
  for (const chunk of chunks) {
    for (const id of chunk.moduleIds) checkRuntime(id, id);
    for (const specifier of [...chunk.imports, ...chunk.dynamicImports])
      assert(
        outputs.has(specifier) ||
          isBuiltin(specifier) ||
          specifier === "clickbox" ||
          specifier === "@clickhouse/client",
        "Unexpected external import " + specifier,
      );
  }
}
