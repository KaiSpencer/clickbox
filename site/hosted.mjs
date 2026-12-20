import { gzipSync } from "node:zlib";
import { existsSync } from "node:fs";
import { build } from "esbuild";
import { Resvg } from "@resvg/resvg-js";
import { readFileSync, writeFileSync, copyFileSync, mkdirSync } from "node:fs";
import { demoInput, parserPackage, workerInputs } from "./inputs.mjs";
const read = (path) => readFileSync(path, "utf8");
const out = "dist/hosted/";
mkdirSync(out + "docs", { recursive: true });
const parser = parserPackage;
const inputs = workerInputs();
const { binary, parserBinary } = inputs;
const analytics = process.env.VERCEL_ENV === "production";
if (analytics) {
  await build({
    entryPoints: ["analytics.js"],
    bundle: true,
    minify: true,
    format: "esm",
    outdir: out,
  });
}
function readPage(path) {
  const html = read("dist/" + path);
  return analytics
    ? html.replace(
        "<title>",
        '<script type="module" src="/analytics.js"></script><title>',
      )
    : html;
}
const preload = '<script type="module" src="/preload.js"></script>';
writeFileSync(
  out + "docs/index.html",
  readPage("docs/index.html").replace("</body>", preload + "</body>"),
);
copyFileSync("dist/favicon.svg", out + "favicon.svg");
const png = new Resvg(read("dist/favicon.svg"), {
  fitTo: { mode: "width", value: 32 },
})
  .render()
  .asPng();
const header = Buffer.from([
  0, 0, 1, 0, 1, 0, 32, 32, 0, 0, 1, 0, 32, 0, 0, 0, 0, 0, 22, 0, 0, 0,
]);
header.writeUInt32LE(png.length, 14);
writeFileSync(out + "favicon.ico", Buffer.concat([header, png]));
const engine = "node_modules/chdb-wasm/dist/";
mkdirSync(out + "engine", { recursive: true });
copyFileSync(parser + "wasm/parser.wasm", out + "engine/" + parserBinary);
copyFileSync(engine + "st/chdb.mjs", out + "engine/chdb.mjs");
if (!existsSync(out + "engine/" + binary))
  writeFileSync(
    out + "engine/" + binary,
    gzipSync(readFileSync(engine + "st/chdb.wasm")),
  );
const options = {
  entryPoints: {
    preload: "preload.js",
    worker: "browser-worker.js",
    "sql-editor": "sql-editor.js",
  },
  inject: ["./browser-buffer.js"],
  external: ["path", "@clickhouse/client", "chdb", "/engine/chdb.mjs"],
  format: "esm",
  bundle: true,
  minify: true,
  outdir: out,
  treeShaking: true,
  plugins: [demoInput(inputs)],
};
await build(options);
await build({
  ...options,
  external: [...options.external, "typescript", "twoslash/core"],
  entryPoints: ["snapshot.js"],
  outdir: "dist",
  outExtension: { ".js": ".mjs" },
});
writeFileSync(
  out + "index.html",
  readPage("index.html").replace(
    '<body data-live="false">',
    () =>
      `<body data-live="browser">${preload}<script>${read("browser-bridge.js")}</script><script type="module" src="/sql-editor.js"></script>`,
  ),
);
writeFileSync(
  out + "licenses.txt",
  [
    read("node_modules/@vercel/analytics/LICENSE"),
    read(parser + "LICENSE"),
    read("node_modules/chdb-wasm/LICENSE"),
    read("node_modules/buffer/LICENSE"),
    read("node_modules/ieee754/LICENSE"),
    read("node_modules/base64-js/LICENSE"),
    read("../node_modules/effect/LICENSE"),
    read("node_modules/typescript/LICENSE.txt"),
    ...["twoslash", "twoslash-protocol", "@typescript/vfs"].map((pkg) =>
      read("node_modules/" + pkg + "/LICENSE"),
    ),
    read("node_modules/typescript/ThirdPartyNoticeText.txt"),
    ...Object.keys(JSON.parse(read("package-lock.json")).packages)
      .filter((k) =>
        /node_modules\/(?:@codemirror|@lezer|style-mod|w3c-keyname|crelt)/.test(
          k,
        ),
      )
      .map((k) => k + "\n" + read(k + "/LICENSE")),
  ].join("\n"),
);
mkdirSync(out + "playground", { recursive: true });
const examples = [
  "queries/get_events_alias",
  "queries/ranked-events",
  "queries/event_summary",
  "queries/by_id",
  "commands/insert-event",
].map((file) => read("../e2e/" + file + ".sql").trim());
examples[0] = examples[0].replace("AS label", "AS label, workspace_id");
examples.push(read("../e2e/queries/observability/slow-traces.sql").trim());
const { snapshot } = await import("./dist/snapshot.mjs");
const { default: factory } =
  await import("./node_modules/chdb-wasm/dist/st/chdb.mjs");
const initial = await snapshot(
  factory,
  readFileSync(engine + "st/chdb.wasm"),
  readFileSync(parser + "wasm/parser.wasm"),
  examples[0],
);
const serialized = JSON.stringify(initial, (_, value) =>
  value instanceof Map ? { $map: [...value] } : value,
);
const playground = await build({
  entryPoints: ["playground.js"],
  bundle: true,
  format: "esm",
  write: false,
  define: { INITIAL_SAMPLE: JSON.stringify(serialized) },
});
writeFileSync(
  out + "playground/index.html",
  readPage("playground/index.html")
    .replace("/* initial SQL */", () =>
      examples[0]
        .replaceAll("&", "&amp;")
        .replaceAll('"', "&quot;")
        .replaceAll("<", "&lt;"),
    )
    .replace(/\/\* examples \*\/\s*\[\]/, () =>
      JSON.stringify(examples).replaceAll("<", "\\u003c"),
    )
    .replace("/* bridge */", () => read("browser-bridge.js"))
    .replace("/* playground */", () =>
      playground.outputFiles[0].text.replaceAll("</script", "<\\/script"),
    ),
);
