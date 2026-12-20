import { annotate } from "./ts-preview.js";
import { open, describe, run, tables, migrate, batch } from "./engine.js";
import { typeOf } from "../packages/clickbox/src/sql.ts";
import ts from "typescript";
import { query, lib } from "./dist/worker-input.js";

const ready = open().catch((error) => ({ error }));
const files = new Map([
  ["/lib.d.ts", lib],
  ["/client.d.ts", "declare const client: unknown;"],
]);
let version = 0;
const service = ts.createLanguageService({
  getCompilationSettings: () => ({
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    strict: true,
    types: [],
    skipLibCheck: true,
  }),
  getScriptFileNames: () => [...files.keys()],
  getScriptVersion: (path) => (path.endsWith(".d.ts") ? "0" : String(version)),
  getScriptSnapshot: (path) =>
    files.has(path) ? ts.ScriptSnapshot.fromString(files.get(path)) : undefined,
  getCurrentDirectory: () => "/",
  getDefaultLibFileName: () => "/lib.d.ts",
  fileExists: (path) => files.has(path),
  readFile: (path) => files.get(path),
  readDirectory: () => [],
});
function fields(map) {
  return [...map]
    .map(
      ([name, type]) =>
        JSON.stringify(name).replace(/^"(\w+)"$/, "$1") +
        ": " +
        typeOf(type) +
        ";",
    )
    .join(" ");
}
async function infer(sql, code) {
  const result = await describe(sql),
    row = fields(result.row);
  const info = {
    row,
    params: fields(result.params),
    types: result.params,
    columns: result.row,
    rowTypes: new Map([...result.row].map(([name, t]) => [name, typeOf(t)])),
    paramTypes: new Map(
      [...result.params].map(([name, t]) => [name, typeOf(t)]),
    ),
    kind: result.kind,
    text: result.text,
  };
  if (code === undefined) return info;
  files.set("/get_events.sql.ts", result.text.replace(/^import .*$/m, query));
  const file = "/app.ts";
  files.set(file, code);
  version++;
  const nodes = [
    ...service.getSyntacticDiagnostics(file),
    ...service.getSemanticDiagnostics(file),
  ].map((d) => ({
    type: "error",
    start: d.start,
    length: d.length,
    text: ts.flattenDiagnosticMessageText(d.messageText, "\n"),
  }));
  for (const match of code.matchAll(/\b[a-zA-Z_]\w*/g)) {
    const hint = service.getQuickInfoAtPosition(file, match.index);
    if (hint)
      nodes.push({
        type: "hover",
        start: hint.textSpan.start,
        length: hint.textSpan.length,
        text: ts.displayPartsToString(hint.displayParts),
      });
  }
  return { nodes, ...info };
}
async function lookup(sql, method, at) {
  const namesInQuery = [...sql.matchAll(/\b(?:from|join|into)\s+(\w+)/gi)].map(
    (m) => m[1],
  );
  const schema = Object.fromEntries(
    (namesInQuery.length ? namesInQuery : [...tables.keys()]).flatMap(
      (name) => tables.get(name)?.columns || [],
    ),
  );
  const prefix = sql.slice(0, at);
  const from = at - prefix.match(/\w*$/)[0].length;
  const to = at + sql.slice(at).match(/^\w*/)[0].length;
  const name = sql.slice(from, to);
  const detail = (type) => type + " → " + typeOf(type);
  if (method === "completion") {
    const param = prefix.match(/(\w+)\s*=\s*\{\w*$/);
    if (param && Object.hasOwn(schema, param[1])) {
      const label =
        param[1].replace(/_(.)/g, (_, c) => c.toUpperCase()) +
        ":" +
        schema[param[1]] +
        "}";
      return [{ from, to: to + Number(sql[to] === "}"), label, apply: label }];
    }
    const names = /\bfrom\s+$/i.test(sql.slice(0, from))
      ? [...tables.keys()]
      : Object.keys(schema);
    return names.map((label) => ({
      from,
      to,
      label,
      apply: label,
      detail: tables.has(label) ? "Table" : detail(schema[label]),
    }));
  }
  let text;
  if (Object.hasOwn(schema, name)) text = detail(schema[name]);
  else if (tables.has(name))
    text = tables
      .get(name)
      .columns.map(([k, v]) => k + "  " + detail(v))
      .join("\n");
  else {
    const { row, params } = await describe(sql);
    if (name.toUpperCase() === "SELECT")
      text = "type Row = { " + fields(row) + " }";
    else if (row.has(name) || params.has(name))
      text = detail(row.get(name) || params.get(name));
  }
  return text ? [{ start: from, length: to - from, text }] : [];
}
// A connection owns its SET parameters. Keep each request atomic.
let queue = Promise.resolve();
self.onmessage = ({ data }) => {
  queue = queue.then(async () => {
    const { id, sql = "", code, method, at, action } = data;
    try {
      const failure = await ready;
      if (failure) throw failure.error;
      if (sql.length > 4096 || code?.length > 4096)
        throw Error("Keep demo files under 4,096 characters.");
      const value =
        action === "annotate"
          ? annotate(data)
          : action === "batch"
            ? await batch(sql)
            : action === "state"
              ? { tables }
              : action === "run"
                ? await run(sql, data.bindings)
                : action === "migrate"
                  ? await migrate(data)
                  : method
                    ? await lookup(sql, method, at)
                    : await infer(sql, code);
      self.postMessage({ id, value });
    } catch (error) {
      let cause = error;
      while (cause?.cause) cause = cause.cause;
      self.postMessage({
        id,
        value: method
          ? []
          : { error: String(cause?.message || cause).slice(0, 500) },
      });
    }
  });
};
