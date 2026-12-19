import { readFileSync } from "node:fs";
import { Parser } from "@clickbox/core/wasm";
import { inspectQuery } from "@clickbox/analyzer/query";

await Parser.init();

export function sqlModule(path: string | URL) {
  const sql = readFileSync(path, "utf8");
  const result = Parser.parse(sql);
  if (!result.ast)
    throw new SyntaxError(
      result.error?.message ?? result.ast_error ?? "Missing SQL tree",
    );
  const { text, params, bindings } = inspectQuery(sql, result.ast);
  const factory = bindings ? "command" : "query";
  return `import { ${factory} } from "clickbox"; export default ${factory}(${JSON.stringify({ compiled: text })}, Object.fromEntries(${JSON.stringify(Object.entries(params))}));`;
}
