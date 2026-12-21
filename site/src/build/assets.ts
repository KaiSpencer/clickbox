import { findPackageJSON } from "node:module";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";

// chdb-wasm exposes its threaded worker only. The playground ships its
// single-threaded distribution so it works without cross-origin isolation.
export function asset(name: string, file: string) {
  const manifest = findPackageJSON(name, import.meta.url);
  if (!manifest) throw Error("Cannot resolve " + name);
  return join(dirname(manifest), file);
}
export function version(name: string): string {
  return JSON.parse(readFileSync(asset(name, "package.json"), "utf8")).version;
}
export const parserWasm = asset("@clickhouse/wasm-parser", "wasm/parser.wasm");
export const engineWasm = asset("chdb-wasm", "dist/st/chdb.wasm");
export const engineModule = asset("chdb-wasm", "dist/st/chdb.mjs");

export const runtimeAssets = {
  binary: "chdb-" + version("chdb-wasm") + ".bin",
  parserBinary: "parser-" + version("@clickhouse/wasm-parser") + ".wasm",
};
