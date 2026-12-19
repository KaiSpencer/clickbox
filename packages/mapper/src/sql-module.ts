import { readFileSync } from "node:fs";
import { Parser } from "@clickbox/core/wasm";
import { inspectQuery, joinProfile } from "@clickbox/analyzer/query";

await Parser.init();

export function sqlModule(path: string | URL) {
  const sql = readFileSync(path, "utf8");
  const result = Parser.parse(sql);
  if (!result.ast)
    throw new SyntaxError(
      result.error?.message ?? result.ast_error ?? "Missing SQL tree",
    );
  const statement = inspectQuery(sql, result.ast);
  if (statement.kind === "insert")
    return `import { insert } from "clickbox"; export default insert(${JSON.stringify(statement.table)}, ${JSON.stringify(statement.columns)});`;
  const { text, params, kind: factory } = statement;
  const options =
    factory === "query" && joinProfile() !== undefined
      ? ", " + JSON.stringify({ joinUseNulls: joinProfile() })
      : "";
  return `import { ${factory} } from "clickbox"; export default ${factory}(${JSON.stringify({ compiled: text })}, Object.fromEntries(${JSON.stringify(Object.entries(params))})${options});`;
}
