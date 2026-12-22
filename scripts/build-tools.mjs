import { build } from "esbuild";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  chmod,
  readFile,
  writeFile,
  rm,
  mkdir,
  copyFile,
  readdir,
} from "node:fs/promises";

// Share lazy chunks and one parser between the CLI and SQL tooling.
const outdir = "packages/cli/dist";
await rm(outdir, { recursive: true, force: true });
const parser = "packages/core/node_modules/@clickhouse/wasm-parser";
const wasm = await readFile(parser + "/wasm/parser.wasm");
const digest = createHash("sha256").update(wasm).digest("hex");
if (
  digest !== "dfe5374a44e2cb4e068777365b4468225d938b5be31bc15a5e7c102a868d3002"
)
  throw Error("Unexpected parser.wasm");
await mkdir(outdir + "/parser", { recursive: true });
await mkdir(outdir + "/wasm", { recursive: true });
await writeFile(outdir + "/wasm/parser.wasm", wasm);
for (const file of [
  "full-node",
  "parser",
  "wasi-node",
  "wasi-browser",
  "types",
])
  await copyFile(
    parser + "/dist/" + file + ".js",
    outdir + "/parser/" + file + ".js",
  );
const version = JSON.parse(
  await readFile("packages/cli/package.json", "utf8"),
).version;
const { metafile } = await build({
  entryPoints: {
    index: "packages/cli/src/index.ts",
    server: "packages/mapper/src/server.ts",
    register: "packages/mapper/src/index.ts",
    plugin: "packages/mapper/src/plugin.ts",
    probe: "packages/analyzer/src/probe.ts",
  },
  define: { __CLICKBOX_VERSION__: JSON.stringify(version) },
  plugins: [
    {
      name: "parser",
      setup(b) {
        b.onResolve({ filter: /^@clickhouse\/wasm-parser$/ }, () => ({
          path: "./parser/full-node.js",
          external: true,
        }));
      },
    },
  ],
  outdir,
  platform: "node",
  alias: {
    "jsonc-parser": "./packages/cli/node_modules/jsonc-parser/lib/esm/main.js",
  },
  target: "node24",
  format: "esm",
  bundle: true,
  splitting: true,
  minify: true,
  metafile: true,
  external: ["chdb", "@clickhouse/lexer"],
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
    throw new Error("Unexpected tooling dependency: " + input);
}
const licenses = new Set([parser]);
for (const input of Object.keys(metafile.inputs)) {
  const match = input.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+/);
  if (match) licenses.add(match[0]);
}
const notices = [
  "ClickHouse parser source: " +
    JSON.parse(await readFile("packages/core/package.json", "utf8"))
      .dependencies["@clickhouse/wasm-parser"] +
    "\nparser.wasm SHA-256: " +
    digest,
];
for (const folder of [...licenses].sort()) {
  const meta = JSON.parse(await readFile(join(folder, "package.json"), "utf8"));
  const files = (await readdir(folder)).filter((f) =>
    /^(licen[sc]e|notice)(\..*)?$/i.test(f),
  );
  if (!files.length) throw Error("Missing third-party notice: " + meta.name);
  notices.push(meta.name + "@" + meta.version + " " + meta.license);
  for (const file of files)
    notices.push(await readFile(join(folder, file), "utf8"));
}
await writeFile(outdir + "/THIRD-PARTY.txt", notices.join("\n"));
const eager = new Set();
function visit(file, checkingLoader = false) {
  if (eager.has(file)) return;
  eager.add(file);
  const output = metafile.outputs[file];
  for (const path of Object.keys(output.inputs)) {
    if (/node_modules\/(?:effect|@effect)\//.test(path) && checkingLoader)
      throw Error("Effect bundled into SQL loader: " + path);
    if (path.includes("/@clickhouse/client/"))
      throw new Error("Unexpected eager dependency: " + path);
  }
  for (const link of output.imports)
    if (!link.external && link.kind !== "dynamic-import")
      visit(link.path, checkingLoader);
}
for (const output of Object.values(metafile.outputs)) {
  for (const link of output.imports) {
    if (link.external && link.path.startsWith("@clickbox/"))
      throw Error("Unbundled internal package: " + link.path);
  }
}
const file = outdir + "/index.js";
visit(outdir + "/register.js", true);
visit(outdir + "/plugin.js", true);
visit(file);
visit(outdir + "/server.js");
visit(outdir + "/probe.js");
for (const [path, output] of Object.entries(metafile.outputs)) {
  if (output.entryPoint === "packages/lsp/src/server.ts") visit(path);
}
await chmod(file, 0o755);
