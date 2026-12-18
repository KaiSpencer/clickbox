import { readFileSync } from "node:fs";
import { Parser } from "@clickbox/core/wasm";
import { inspectInsert, inspectQuery } from "@clickbox/analyzer/query";

await Parser.init();

export function sqlModule(path: string | URL) {
  const sql = readFileSync(path, "utf8");
  const insert = inspectInsert(sql);
  if (insert) return moduleSource("command", insert);
  const result = Parser.parse(sql);
  if (!result.ast)
    throw new SyntaxError(
      result.error?.message ?? result.ast_error ?? "Missing SQL tree",
    );
  return moduleSource("query", inspectQuery(sql, result.ast));
}
function moduleSource(
  factory: "query" | "command",
  { text, params }: ReturnType<typeof inspectQuery>,
) {
  return `import { ${factory} } from "clickbox"; export default ${factory}(${JSON.stringify(text)}, Object.fromEntries(${JSON.stringify(Object.entries(params))}));`;
}
