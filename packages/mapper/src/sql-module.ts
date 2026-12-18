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
  const { text, params } = inspectQuery(sql, result.ast);
  return `import { query } from "clickbox"; export default query(${JSON.stringify(text)}, Object.fromEntries(${JSON.stringify(Object.entries(params))}));`;
}
