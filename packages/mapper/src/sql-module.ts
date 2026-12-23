import { readFileSync } from "node:fs";
import { Parser } from "@clickbox/core/wasm";
import { syntaxMessage } from "@clickbox/core/dictionary";
import { inspectQuery, joinProfile } from "@clickbox/analyzer/query";
import { sourceHash } from "./source-hash.ts";

await Parser.init();

export function sqlModule(path: string | URL) {
  const sql = readFileSync(path, "utf8");
  const result = Parser.parse(sql);
  if (!result.ast)
    throw new SyntaxError(
      syntaxMessage(
        sql,
        result.error?.message ?? result.ast_error ?? "Missing SQL tree",
      ),
    );
  const statement = inspectQuery(sql, result.ast);
  const hash = { sourceHash: sourceHash(sql) };
  if (statement.kind === "insert")
    return `import { insert } from "clickbox"; export default insert(${JSON.stringify(statement.table)}, ${JSON.stringify(statement.columns)}, ${JSON.stringify(hash)});`;
  const { text, params, kind: factory } = statement;
  const options =
    factory === "query"
      ? ", " + JSON.stringify({ joinUseNulls: joinProfile() })
      : "";
  return `import { ${factory} } from "clickbox"; export default ${factory}(${JSON.stringify({ compiled: text, ...hash })}, Object.fromEntries(${JSON.stringify(Object.entries(params))})${options});`;
}
