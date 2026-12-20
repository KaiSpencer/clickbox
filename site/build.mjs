import { examples as demoFrames } from "./demos.mjs";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { marked } from "marked";
import hljs from "highlight.js";
const read = (p) => readFileSync(p, "utf8");
const icon = (n) => {
  const svg = read("node_modules/lucide-static/icons/" + n + ".svg");
  return svg.slice(svg.indexOf("<svg"));
};
const repo = "https://github.com/KaiSpencer/clickbox";
import { pages, notes } from "./guides.mjs";
const examples = [
  [
    "Parameters",
    "get_events",
    "getEvents",
    "workspaceId: 42n",
    "id: bigint; name: string",
  ],
  [
    "Aggregates",
    "observability/slow-traces",
    "slowTraces",
    'environment: "prod", thresholdMs: 450',
    "trace_id: string; slowest_ms: number",
  ],
  [
    "Arrays",
    "observability/latency-percentiles",
    "percentiles",
    'environment: "prod"',
    "service: string; latency_ms: number[]",
  ],
];
const copy =
  '<button aria-label="Copy code" class="copy">' + icon("copy") + "</button>";
function block(text, lang = "", label = lang) {
  const html = hljs.highlight(text, {
    language: hljs.getLanguage(lang) ? lang : "plaintext",
  }).value;
  return `<div class="block"><header>${label}${copy}</header><pre><code>${html}</code></pre></div>`;
}
const demo = examples
  .map(([title, path, name, args, row], i) => {
    const file = path.split("/").pop() + ".sql";
    return `<div class="sample" ${i ? "hidden" : ""}>${block(read("../e2e/queries/" + path + ".sql").trim(), "sql", icon("database") + file)}${block(`import ${name} from "./${file}";\n\nconst rows = await ${name}.run(client, { ${args} });`, "ts", "<b>TS</b> app.ts")}<div class="result">Illustrative row type <code>{ ${row} }</code></div></div>`;
  })
  .join("");
const command = "npm install -D clickbox-cli";
const installActions = (cta = "") => `<div class="install">
<button data-setup="command" aria-label="Copy install command"><span>$</span><code>${command}</code>${icon("copy")}</button>
${cta}
<button data-setup="agent">${icon("bot")} Copy agent prompt ${icon("copy")}</button>
</div>`;
const overview = `<h1>Clickbox</h1><p class="lead">The ClickHouse toolbox I always wanted.</p>
<p>Import <code>.sql</code> files directly into TypeScript. Clickbox infers parameters and result rows from your ClickHouse schema without a code generation step.</p>
<div class="actions"><a href="#getting-started">Quickstart ${icon("arrow-right")}</a><a href="${repo}">${icon("github")} GitHub</a></div>
${installActions()}
<h2 id="overview/examples">Typed SQL imports</h2>
<div class="demo"><div class="tabs">${examples.map(([title], i) => `<button aria-pressed="${!i}">${title}</button>`).join("")}</div>${demo}</div>
<p><a href="#imports">Set up typed imports</a> · <a href="#clients">Promise and Effect clients</a> · <a href="#inserts">Bulk inserts</a></p>
<h2 id="overview/check">Check a query</h2><p>With Node 24+ and <code>CLICKBOX_URL</code> set to your database, check a folder of SQL files in a trusted project.</p>${block("npm install -D clickbox-cli\nnpx clickbox check --live queries", "sh", "Terminal")}
<p><a href="#checks">Check queries offline and in CI →</a></p>
<h2 id="overview/schema">Manage your schema</h2><p><a href="#migrations">Preview SQL migrations</a> before applying them, then <a href="#backfills">backfill materialized views</a> in resumable batches.</p>`;
let nav = "",
  articles = "";
for (const [i, [id, title, symbol, group, source, markdown]] of [
  ...pages,
  ...notes,
].entries()) {
  if (group) nav += "<strong>" + group + "</strong>";
  if (symbol) nav += `<a href="#${id}">${icon(symbol)}${title}</a>`;
  let body = overview;
  if (i) {
    const ids = new Set();
    body = marked
      .parse(markdown, {
        renderer: Object.assign(new marked.Renderer(), {
          code({ text, lang }) {
            return block(text, lang);
          },
          heading({ tokens, depth }) {
            const label = this.parser.parseInline(tokens);
            let slug = label
              .replace(/<[^>]*>/g, "")
              .toLowerCase()
              .replace(/[^\w -]/g, "")
              .replaceAll(" ", "-");
            while (ids.has(slug)) slug += "-1";
            ids.add(slug);
            return `<h${depth} id="${id}/${slug}">${label}</h${depth}>`;
          },
        }),
      })
      .replace(/href="([^"]+)"/g, (_, path) => {
        if (/^https?:/.test(path)) return _;
        const [name, anchor] = path.split("#");
        const target = name ? name.replace(/\.md$/, "") : id;
        if ([...pages, ...notes].some(([key]) => key === target))
          return `href="#${target}${anchor ? "/" + anchor : ""}"`;
        return `href="${new URL(path, repo + "/blob/main/docs/")}"`;
      });
  }
  if (id === "getting-started")
    body = body.replace("</p>", () => "</p>" + installActions());
  const design = notes.find((item) => item[4] === id);
  if (design)
    body += '<p><a href="#' + design[0] + '">' + design[1] + " →</a></p>";
  const neighbors = symbol
    ? [i - 1, i + 1]
    : [pages.findIndex(([key]) => key === source)];
  articles += `<article id="${id}" data-source="${source || id}" hidden><div class="crumb">Docs ${icon("chevron-right")} ${title}<a href="${repo}/blob/main/${i ? "docs/" + source + ".md" : "README.md"}">${icon("file-text")} Source</a></div>${body}<footer>${neighbors
    .filter((j) => pages[j])
    .map(
      (j) =>
        `<a href="#${pages[j][0]}">${j < i ? "← " : ""}${pages[j][1]}${j > i ? " →" : ""}</a>`,
    )
    .join("")}</footer></article>`;
}
const font = (path) =>
  readFileSync("node_modules/" + path + ".woff2").toString("base64");
mkdirSync("dist/docs", { recursive: true });
const logo = read("home.html")
  .match(/<svg[\s\S]*?<\/svg>/)[0]
  .replace("0 0 100 106", "-3 0 106 106")
  .replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"');
writeFileSync("dist/favicon.svg", logo);
const shell = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Clickbox docs</title><link rel="icon" type="image/svg+xml" href="favicon.svg"><style>
@font-face{font-family:Inter;src:url(data:font/woff2;base64,${font("@fontsource-variable/inter/files/inter-latin-wght-normal")})}
@font-face{font-family:Plex;src:url(data:font/woff2;base64,${font("@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-400-normal")})}
</style>
<!-- licenses -->`;
const docs = `<body>
<div class="layout"><aside><div class="brand"><a href="../index.html"><span>${icon("box")}</span>Clickbox</a><button id="theme" aria-label="Toggle theme">${icon("sun-moon")}</button><button id="menu" aria-label="Toggle navigation">${icon("menu")}</button></div>
<button id="search">${icon("search")} Search docs <kbd>⌘ K</kbd></button>
<nav>${nav}</nav></aside>
<main>${articles}</main><section></section></div>
<dialog><input type="search" placeholder="Search docs…" aria-label="Search docs"><div id="hits"></div></dialog>
<script>${read("app.js")}</script></body></html>`;
const licenses = `<!-- ${[
  "lucide-static",
  "@fontsource-variable/inter",
  "@fontsource/ibm-plex-mono",
]
  .map((pkg) => read("node_modules/" + pkg + "/LICENSE"))
  .join("\n")
  .replaceAll("--", "- -")} -->`;
function emit(path, title, css, body) {
  const hints = path === "" || path === "playground/";
  writeFileSync(
    "dist/" + path + "index.html",
    shell
      .replace("Clickbox docs", title)
      .replace(
        'href="favicon.svg"',
        path ? 'href="../favicon.svg"' : 'href="favicon.svg"',
      )
      .replace(
        "</style>",
        () =>
          read(css) +
          (hints ? read("hint.css") : "") +
          "</style>" +
          (hints ? "<script>" + read("hint.js") + "</script>" : ""),
      )
      .replace("<!-- licenses -->", () => licenses) +
      (path === "playground/"
        ? body
        : body.replace(
            "</body>",
            () => `<script>${read("setup.js")}</script></body>`,
          )),
  );
}
mkdirSync("dist/playground", { recursive: true });
emit(
  "playground/",
  "Playground · Clickbox",
  "playground.css",
  read("playground.html").replace(/@icon\(([\w-]+)\)/g, (_, name) =>
    icon(name),
  ),
);
const demos = await demoFrames();
emit("docs/", "Clickbox docs", "style.css", docs);
emit(
  "",
  "Clickbox · ClickHouse for TypeScript",
  "home.css",
  read("home.html")
    .replace("@install", () =>
      installActions(
        `<a href="docs/index.html#getting-started">Get started ${icon("arrow-right")}</a>`,
      ),
    )
    .replace(/@icon\(([\w-]+)\)/g, (_, name) => icon(name))
    .replaceAll("@repo", repo)
    .replace(
      "@script",
      () =>
        "const {frames,clients}=" +
        JSON.stringify(demos).replaceAll("<", "\\u003c") +
        ";\n" +
        read("home.js"),
    ),
);
