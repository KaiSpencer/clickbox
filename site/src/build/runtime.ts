import { asset, engineModule, engineWasm, parserWasm } from "./assets.ts";
import { dirname, resolve } from "node:path";
import { gzipSync } from "node:zlib";

import { build } from "esbuild";
import { Resvg } from "@resvg/resvg-js";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  copyFileSync,
  mkdirSync,
} from "node:fs";
import { demoInput, workerInputs } from "./inputs.ts";
const read = (path: string) => readFileSync(path, "utf8");

export async function runtime() {
  const out = "dist/public/";
  mkdirSync(out, { recursive: true });

  const inputs = workerInputs();
  const { binary, parserBinary } = inputs;
  const logo = read("logo.svg")
    .replace("0 0 100 106", "-3 0 106 106")
    .replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"');
  writeFileSync(out + "favicon.svg", logo);
  const png = new Resvg(logo, {
    fitTo: { mode: "width", value: 32 },
  })
    .render()
    .asPng();
  const header = Buffer.from([
    0, 0, 1, 0, 1, 0, 32, 32, 0, 0, 1, 0, 32, 0, 0, 0, 0, 0, 22, 0, 0, 0,
  ]);
  header.writeUInt32LE(png.length, 14);
  writeFileSync(out + "favicon.ico", Buffer.concat([header, png]));

  mkdirSync(out + "engine", { recursive: true });
  copyFileSync(parserWasm, out + "engine/" + parserBinary);
  copyFileSync(engineModule, out + "engine/chdb.mjs");
  if (!existsSync(out + "engine/" + binary))
    writeFileSync(out + "engine/" + binary, gzipSync(readFileSync(engineWasm)));
  const options = {
    entryPoints: {
      worker: "browser-worker.js",
    },
    inject: ["./browser-buffer.js"],
    external: ["path", "@clickhouse/client", "chdb", "/engine/chdb.mjs"],
    format: "esm" as const,
    bundle: true,
    minify: true,
    outdir: out,
    treeShaking: true,
    plugins: [demoInput(inputs)],
  };
  const worker = await build({ ...options, metafile: true });
  await build({
    ...options,
    external: [...options.external, "typescript", "twoslash/core"],
    entryPoints: ["snapshot.js"],
    outdir: "dist",
    outExtension: { ".js": ".mjs" },
  });

  // Include licenses for the actual worker dependency graph, including transitive packages.
  const notices = new Set([
    asset("lucide-static", "LICENSE"),
    asset("@fontsource-variable/inter", "LICENSE"),
    asset("@fontsource/ibm-plex-mono", "LICENSE"),
    asset("chdb-wasm", "LICENSE"),
    asset("@clickhouse/wasm-parser", "LICENSE"),
    asset("typescript", "LICENSE.txt"),
    asset("typescript", "ThirdPartyNoticeText.txt"),
  ]);
  for (const file of Object.keys(worker.metafile.inputs)) {
    if (!file.includes("node_modules/")) continue;
    let dir = dirname(resolve(file));
    while (dir !== dirname(dir) && !existsSync(dir + "/package.json"))
      dir = dirname(dir);
    if (existsSync(dir + "/LICENSE")) notices.add(dir + "/LICENSE");
  }
  writeFileSync(out + "licenses.txt", [...notices].sort().map(read).join("\n"));
  const examples = [
    "queries/get_events_alias",
    "queries/ranked-events",
    "queries/event_summary",
    "queries/by_id",
    "commands/insert-event",
  ].map((file) => read("../e2e/" + file + ".sql").trim());
  examples[0] = examples[0]!.replace("AS label", "AS label, workspace_id");
  examples.push(read("../e2e/queries/observability/slow-traces.sql").trim());
  const { snapshot } = await import(resolve("dist/snapshot.mjs"));
  const { default: factory } = await import(engineModule);
  const initial = await snapshot(
    factory,
    readFileSync(engineWasm),
    readFileSync(parserWasm),
    examples[0],
  );
  return { examples, initial };
}
