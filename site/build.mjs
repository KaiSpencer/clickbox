import { examples as demoFrames } from "./demos.mjs";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { marked } from "marked";
import { highlight, prepareSnippets } from "./snippets.mjs";
const read = (p) => readFileSync(p, "utf8");
const icon = (n) => {
  const svg = read("node_modules/lucide-static/icons/" + n + ".svg");
  return svg.slice(svg.indexOf("<svg"));
};
const repo = "https://github.com/KaiSpencer/clickbox";
import { pages } from "./guides.mjs";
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
const labels = {
  sh: "Terminal",
  text: "Output",
  sql: "SQL",
  ts: "TypeScript",
  js: "JavaScript",
  json: "JSON",
};
// A fence such as `text Usage` names its own label after the language.
function block(text, info = "", label) {
  const [lang, ...title] = info.split(" ");
  label ??= title.join(" ") || labels[lang] || lang;
  const html =
    snippets.get(text) ?? highlight(text, info === "text Usage" ? "sh" : lang);
  return `<div class="block"><header>${label}${copy}</header><pre><code>${html}</code></pre></div>`;
}
function clients(promise, effect, label = "TypeScript") {
  return `<div class="block"><header><div class="client-tabs" role="group" aria-label="Client API"><button data-client="Promise" aria-pressed="true">Promise</button><button data-client="Effect" aria-pressed="false">Effect</button></div><span>${label}</span>${copy}</header><pre data-api="Promise"><code>${snippets.get(promise)}</code></pre><pre data-api="Effect" hidden><code>${snippets.get(effect)}</code></pre></div>`;
}
const samples = examples.map(([, path, name, args]) => {
  const file = path.split("/").pop() + ".sql";
  return [
    { lang: "sql", text: read("../e2e/queries/" + path + ".sql").trim() },
    {
      lang: "ts",
      text: `import ${name} from "./${file}";

const rows = await ${name}.run(client, { ${args} });`,
    },
    {
      lang: "ts",
      text: `import { ClickHouse } from "clickbox/effect";
import { Effect } from "effect";
import ${name} from "./${file}";

const program = Effect.gen(function* () {
  const db = yield* ClickHouse;
  return yield* db.query(${name}, { ${args} });
});

const rows = await Effect.runPromise(
  program.pipe(Effect.provide(ClickHouse.layer(client))),
);`,
    },
  ];
});
const snippets = await prepareSnippets(pages, samples);
const demo = samples
  .map(([sql, promise, effect], i) => {
    const [, path, , , row] = examples[i];
    const file = path.split("/").pop() + ".sql";
    return `<div class="sample" ${i ? "hidden" : ""}>${block(sql.text, "sql", icon("database") + file)}${clients(promise.text, effect.text, "<b>TS</b> app.ts")}<div class="result">Illustrative row type <code>{ ${row} }</code></div></div>`;
  })
  .join("");
const version = JSON.parse(read("../packages/clickbox/package.json")).version;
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
<h2 id="overview/schema">Manage your schema</h2><p>Keep your tables in native SQL. <a href="#migrations">Generate and preview migrations</a> before applying them, <a href="#checks/preview-a-schema-change">see which queries a change affects</a>, then <a href="#backfills">backfill materialized views</a> in resumable batches.</p>
<h2 id="overview/requirements">Requirements</h2><p>Node.js 24 or later and TypeScript 7.1 for typed imports. Clickbox is tested with ClickHouse Server 26.3 and 26.8 and works with ClickHouse Cloud. These docs describe version ${version}. See the <a href="${repo}/blob/main/packages/clickbox/CHANGELOG.md">changelog</a> for what changed.</p>`;
let nav = "",
  articles = "";
const callouts = { NOTE: "info", TIP: "lightbulb", WARNING: "triangle-alert" };
const anchors = new Set();
const links = [];
for (const [i, [id, title, symbol, group, markdown]] of pages.entries()) {
  if (group) nav += "<strong>" + group + "</strong>";
  nav += `<a href="#${id}">${icon(symbol)}${title}</a>`;
  anchors.add(id);
  let body = overview;
  if (markdown) {
    const ids = new Set();
    let promise;
    body = marked
      .parse(markdown, {
        renderer: Object.assign(new marked.Renderer(), {
          code({ text, lang }) {
            if (lang === "ts Promise") {
              if (promise) throw Error("Missing Effect example in " + id);
              promise = text;
              return "";
            }
            if (lang === "ts Effect") {
              if (!promise) throw Error("Missing Promise example in " + id);
              const html = clients(promise, text);
              promise = undefined;
              return html;
            }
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
            anchors.add(id + "/" + slug);
            return `<h${depth} id="${id}/${slug}">${label}</h${depth}>`;
          },
          // GitHub alert syntax, so a note reads the same on both sites.
          blockquote({ tokens }) {
            const html = this.parser.parse(tokens);
            const kind = /^<p>\[!(NOTE|TIP|WARNING)\]\s*/.exec(html);
            if (!kind) return `<blockquote>${html}</blockquote>`;
            return `<div class="callout ${kind[1].toLowerCase()}" role="note">${icon(callouts[kind[1]])}<div>${html.replace(kind[0], "<p>")}</div></div>`;
          },
        }),
      })
      .replace(/href="([^"]+)"/g, (_, path) => {
        if (/^https?:/.test(path)) return _;
        const [name, anchor] = path.split("#");
        const target = name ? name.replace(/\.md$/, "") : id;
        if (pages.some(([key]) => key === target)) {
          const href = target + (anchor ? "/" + anchor : "");
          links.push([id, href]);
          return `href="#${href}"`;
        }
        return `href="${new URL(path, repo + "/blob/main/docs/")}"`;
      });
    if (promise) throw Error("Missing Effect example in " + id);
  }
  if (id === "getting-started")
    body = body.replace("</p>", () => "</p>" + installActions());
  articles += `<article id="${id}" hidden><div class="crumb">Docs ${icon("chevron-right")} ${title}<a href="${repo}/blob/main/${markdown ? "docs/" + id + ".md" : "README.md"}">${icon("file-text")} Source</a></div>${body}<footer>${[
    i - 1,
    i + 1,
  ]
    .filter((j) => pages[j])
    .map(
      (j) =>
        `<a href="#${pages[j][0]}">${j < i ? "← " : ""}${pages[j][1]}${j > i ? " →" : ""}</a>`,
    )
    .join("")}</footer></article>`;
}
// A link to a renamed heading would otherwise land on the top of the page.
const broken = links.filter(([, href]) => !anchors.has(href));
if (broken.length)
  throw Error(
    "Broken docs links:\n" +
      broken.map(([from, href]) => "  " + from + " → #" + href).join("\n"),
  );
const font = (path) =>
  readFileSync("node_modules/" + path + ".woff2").toString("base64");
mkdirSync("dist/docs", { recursive: true });
const logo = read("home.html")
  .match(/<svg[\s\S]*?<\/svg>/)[0]
  .replace("0 0 100 106", "-3 0 106 106")
  .replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"');
writeFileSync("dist/favicon.svg", logo);
const shell = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Clickbox docs</title><!-- meta --><link rel="icon" type="image/svg+xml" href="favicon.svg"><style>
@font-face{font-family:Inter;src:url(data:font/woff2;base64,${font("@fontsource-variable/inter/files/inter-latin-wght-normal")})}
@font-face{font-family:Plex;src:url(data:font/woff2;base64,${font("@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-400-normal")})}
</style>
<!-- licenses -->`;
// Apply a saved or system dark theme before the first paint.
const docs = `<body><script>try{if((localStorage.getItem("theme")||(matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light"))==="dark")document.body.classList.add("dark")}catch{}</script>
<div class="layout"><aside><div class="brand"><a href="../index.html"><span>${icon("box")}</span>Clickbox</a><a class="version" href="${repo}/blob/main/packages/clickbox/CHANGELOG.md" title="Changelog">v${version}</a><button id="theme" aria-label="Toggle theme">${icon("sun-moon")}</button><button id="menu" aria-label="Toggle navigation">${icon("menu")}</button></div>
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
const site = "https://clickbox.dev/";
const attribute = (text) =>
  text.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
function emit(path, title, css, body, description) {
  const url = site + path;
  const meta = [
    ["name", "description", description],
    ["property", "og:title", title],
    ["property", "og:description", description],
    ["property", "og:type", "website"],
    ["property", "og:url", url],
    ["name", "twitter:card", "summary"],
  ]
    .map(
      ([key, name, content]) =>
        `<meta ${key}="${name}" content="${attribute(content)}">`,
    )
    .join("");

  writeFileSync(
    "dist/" + path + "index.html",
    shell
      .replace("Clickbox docs", title)
      .replace(
        "<!-- meta -->",
        () => `<link rel="canonical" href="${attribute(url)}">` + meta,
      )
      .replace(
        'href="favicon.svg"',
        path ? 'href="../favicon.svg"' : 'href="favicon.svg"',
      )
      .replace(
        "</style>",
        () =>
          read(css) +
          read("hint.css") +
          "</style>" +
          ("<script>" + read("hint.js") + "</script>"),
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
  "Edit ClickHouse SQL in your browser and watch the TypeScript types change. Try typed queries, schema migrations and resumable backfills.",
);
const demos = await demoFrames();
emit(
  "docs/",
  "Clickbox docs",
  "style.css",
  docs,
  "Guides and reference for Clickbox: typed SQL imports, query checks, migrations and backfills for ClickHouse and TypeScript.",
);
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
  "The ClickHouse toolbox for TypeScript. Import .sql files with inferred types, check queries offline, and manage schemas, migrations and backfills in native SQL.",
);
