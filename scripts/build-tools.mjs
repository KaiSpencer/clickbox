import { build } from "esbuild";
import { chmod } from "node:fs/promises";

// Separate package outputs keep each executable and its lazy chunks together.
// The native binding and WASM packages locate assets relative to themselves.
for (const [pkg, entry] of [
  ["cli", "index"],
  ["mapper", "server"],
]) {
  const outdir = "packages/" + pkg + "/dist";
  const { metafile } = await build({
    entryPoints: ["packages/" + pkg + "/src/" + entry + ".ts"],
    outdir,
    platform: "node",
    target: "node24",
    format: "esm",
    bundle: true,
    splitting: true,
    minify: true,
    metafile: true,
    external: ["chdb", "@clickhouse/lexer", "@clickhouse/wasm-parser"],
    // CommonJS dependencies use require for Node built-ins.
    banner: {
      js: 'import {createRequire as __requireFrom} from "node:module";const require=__requireFrom(import.meta.url);',
    },
  });
  // Barrel imports can pull the entire platform (including Redis) into
  // either the bootstrap or the dynamically imported SQL server.
  for (const input of Object.keys(metafile.inputs)) {
    if (
      input.endsWith("/@effect/platform-node/dist/index.js") ||
      input.endsWith("/effect/dist/index.js") ||
      input.includes("/@redis/")
    )
      throw new Error("Unexpected tooling dependency in " + pkg + ": " + input);
  }
  const eager = new Set();
  function visit(file) {
    if (eager.has(file)) return;
    eager.add(file);
    const output = metafile.outputs[file];
    for (const path of Object.keys(output.inputs)) {
      if (path.includes("/@clickhouse/client/"))
        throw new Error("Unexpected eager dependency in " + pkg + ": " + path);
    }
    for (const link of output.imports)
      if (!link.external && link.kind !== "dynamic-import") visit(link.path);
  }
  const file = outdir + "/" + entry + ".js";
  visit(file);
  for (const [path, output] of Object.entries(metafile.outputs)) {
    if (output.entryPoint === "packages/lsp/src/server.ts") visit(path);
  }
  if (pkg === "cli") await chmod(file, 0o755);
}
