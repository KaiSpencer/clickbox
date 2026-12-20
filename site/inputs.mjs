import { readFileSync } from "node:fs";
import { query } from "./inference.mjs";
import { sampleProject } from "./sample/project.mjs";
import { scenarios } from "./sample/scenarios.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
export const parserPackage =
  "../packages/cli/node_modules/@clickhouse/wasm-parser/";

// Everything the worker bundle reads from `./dist/worker-input.js`.
export function workerInputs() {
  const contracts = [
    query,
    read("../packages/clickbox/src/index.ts").match(
      /export interface Command[^}]+}/,
    )[0],
    read("../packages/clickbox/src/insert.ts").match(
      /export interface Insert[^}]+}/,
    )[0],
  ].join("\n");
  const lib = [
    "es5",
    "es2015.promise",
    "es2015.iterable",
    "es2015.symbol",
    "es2018.asynciterable",
    "es2020.bigint",
  ]
    .map((name) => read("node_modules/typescript/lib/lib." + name + ".d.ts"))
    .join("\n");
  const { migrations, files } = sampleProject();
  return {
    // Declared history. The worker adapts each table to Memory itself.
    seed: migrations,
    sample: files,
    scenarios,
    binary:
      "chdb-" +
      JSON.parse(read("node_modules/chdb-wasm/package.json")).version +
      ".bin",
    parserBinary:
      "parser-" +
      JSON.parse(read(parserPackage + "package.json")).version +
      ".wasm",
    lib,
    query:
      "type ClickHouseClient=unknown;type Fields=Record<string,string>;" +
      contracts,
  };
}

export const demoInput = (inputs) => ({
  name: "demo-input",
  setup(b) {
    // The embedded analyzer never opens the Node HTTP driver or serializes HTTP bindings.
    b.onResolve({ filter: /^\.\/(http|bindings)\.ts$/ }, (args) =>
      args.kind === "dynamic-import"
        ? { path: args.path, external: true }
        : undefined,
    );
    b.onResolve({ filter: /worker-input\.js$/ }, () => ({
      path: "inputs",
      namespace: "demo",
    }));
    b.onLoad({ filter: /.*/, namespace: "demo" }, () => ({
      loader: "json",
      contents: JSON.stringify(inputs),
    }));
  },
});
