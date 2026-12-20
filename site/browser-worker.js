import { annotate } from "./ts-preview.js";
import {
  open,
  describe,
  fields,
  queryInfo,
  run,
  tables,
  batch,
} from "./engine.js";
import { typeOf } from "../packages/clickbox/src/sql.ts";
import ts from "typescript";
import { query, lib, sample } from "./dist/worker-input.js";
import { apply, impact, load, save } from "./impact.js";
import { typeChecker } from "./typescript.js";

import factory from "/engine/chdb.mjs";
const ready = open(factory)
  .then(() => load(sample))
  .catch((error) => ({ error }));
const checker = typeChecker(lib, query);
async function infer(sql, code) {
  const result = await describe(sql);
  const info = queryInfo(result);
  if (code === undefined) return info;
  checker.files.set("/get_events.sql.ts", checker.module(result.text));
  const file = "/app.ts";
  checker.files.set(file, code);
  checker.touch();
  const nodes = checker
    .diagnostics(file)
    .map(({ start, length, text }) => ({ type: "error", start, length, text }));
  for (const match of code.matchAll(/\b[a-zA-Z_]\w*/g)) {
    const hint = checker.service.getQuickInfoAtPosition(file, match.index);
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
        action === "impact"
          ? await impact(data, checker.callers)
          : action === "save"
            ? await save(data, checker.callers)
            : action === "apply"
              ? await apply(data, checker.callers)
              : action === "annotate"
                ? annotate(data)
                : action === "batch"
                  ? await batch(sql)
                  : action === "state"
                    ? { tables }
                    : action === "run"
                      ? await run(sql, data.bindings)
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
