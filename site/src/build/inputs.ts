import type { Plugin } from "esbuild";
import { asset, runtimeAssets } from "./assets.ts";
import { readFileSync } from "node:fs";
import { contracts } from "./contracts.ts";
import { sampleProject } from "../../sample/project.mjs";
import { scenarios } from "../../sample/scenarios.mjs";

// Shared by the live worker, the build snapshot and CLI parity tests.
export function workerInputs() {
  const lib = [
    "es5",
    "es2015.promise",
    "es2015.iterable",
    "es2015.symbol",
    "es2018.asynciterable",
    "es2020.bigint",
  ]
    .map((name) =>
      readFileSync(asset("typescript", "lib/lib." + name + ".d.ts"), "utf8"),
    )
    .join("\n");
  const { migrations, files } = sampleProject();
  return {
    // Declared history. The worker adapts each table to Memory itself.
    seed: migrations,
    lib,
    sample: files,
    scenarios,
    ...runtimeAssets,
    query:
      "type ClickHouseClient=unknown;type Fields=Record<string,string>;" +
      contracts,
  };
}

export const demoInput = (inputs: ReturnType<typeof workerInputs>): Plugin => ({
  name: "demo-input",
  setup(b) {
    b.onResolve({ filter: /^chdb-wasm\/single-thread$/ }, () => ({
      path: asset("chdb-wasm", "dist/workers.js"),
    }));
    // The embedded analyzer never opens the Node HTTP driver or serializes HTTP bindings.
    b.onResolve({ filter: /^\.\/(http|bindings)\.ts$/ }, (args) =>
      args.kind === "dynamic-import"
        ? { path: args.path, external: true }
        : undefined,
    );
    b.onResolve({ filter: /^virtual:clickbox-inputs$/ }, () => ({
      path: "inputs",
      namespace: "demo",
    }));
    b.onLoad({ filter: /.*/, namespace: "demo" }, () => ({
      loader: "json",
      contents: JSON.stringify(inputs),
    }));
  },
});
