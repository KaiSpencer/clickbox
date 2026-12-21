import { startGuide } from "../../docs-route.js";
import { asset } from "./assets.ts";
import { marked, type Tokens, type Renderer } from "marked";
import hljs from "highlight.js";
import { readFileSync } from "node:fs";
const read = (p: string) => readFileSync(p, "utf8");
export const icon = (n: string) => {
  const svg = read(asset("lucide-static", "icons/" + n + ".svg"));
  return svg.slice(svg.indexOf("<svg"));
};
export const repo = "https://github.com/KaiSpencer/clickbox";
import { pages } from "./guides.ts";
const examples: [string, string, string, string, string][] = [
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
const labels: Record<string, string> = {
  sh: "Terminal",
  text: "Output",
  sql: "SQL",
  ts: "TypeScript",
  js: "JavaScript",
  json: "JSON",
};
// A fence such as `text Usage` names its own label after the language.
function block(text: string, info = "", label?: string) {
  const [lang = "", ...title] = info.split(" ");
  label ??= title.join(" ") || labels[lang] || lang;
  const html = hljs.highlight(text, {
    language: hljs.getLanguage(lang) ? lang : "plaintext",
  }).value;
  return `<div class="block"><header>${label}${copy}</header><pre><code>${html}</code></pre></div>`;
}
const demo = examples
  .map(([, path, name, args, row], i) => {
    const file = path.split("/").pop() + ".sql";
    return `<div class="sample" ${i ? "hidden" : ""}>${block(read("../e2e/queries/" + path + ".sql").trim(), "sql", icon("database") + file)}${block(`import ${name} from "./${file}";\n\nconst rows = await ${name}.run(client, { ${args} });`, "ts", "<b>TS</b> app.ts")}<div class="result">Illustrative row type <code>{ ${row} }</code></div></div>`;
  })
  .join("");
const version = JSON.parse(read("../packages/clickbox/package.json")).version;
const command = "npm install -D clickbox-cli";
export const installActions = (cta = "") => `<div class="install">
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
const anchors = new Set<string>();
const links: [string, string][] = [];
for (const [i, [id, title, symbol, group, markdown]] of pages.entries()) {
  if (group) nav += "<strong>" + group + "</strong>";
  nav += `<a href="#${id}">${icon(symbol)}${title}</a>`;
  anchors.add(id);
  let body = overview;
  if (markdown) {
    const ids = new Set<string>();
    body = marked
      .parse(markdown, {
        async: false,
        renderer: Object.assign(new marked.Renderer(), {
          code({ text, lang }: Tokens.Code) {
            return block(text, lang);
          },
          heading(this: Renderer, { tokens, depth }: Tokens.Heading) {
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
          blockquote(this: Renderer, { tokens }: Tokens.Blockquote) {
            const html = this.parser.parse(tokens);
            const kind = /^<p>\[!(NOTE|TIP|WARNING)\]\s*/.exec(html);
            if (!kind) return `<blockquote>${html}</blockquote>`;
            return `<div class="callout ${kind[1]!.toLowerCase()}" role="note">${icon(callouts[kind[1] as keyof typeof callouts])}<div>${html.replace(kind[0], "<p>")}</div></div>`;
          },
        }),
      })
      .replace(/href="([^"]+)"/g, (_, path) => {
        if (path.startsWith("https://clickbox.dev/playground/"))
          return `href="${path.slice("https://clickbox.dev".length)}"`;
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
        `<a href="#${pages[j]![0]}">${j < i ? "← " : ""}${pages[j]![1]}${j > i ? " →" : ""}</a>`,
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
// Apply a saved or system dark theme before the first paint.
export const docs = `<body><script>try{if((localStorage.getItem("theme")||(matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light"))==="dark")document.body.classList.add("dark")}catch{}</script>
<div id="docs"><div class="layout"><aside><div class="brand"><a href="/"><span>${icon("box")}</span>Clickbox</a><a class="version" href="${repo}/blob/main/packages/clickbox/CHANGELOG.md" title="Changelog">v${version}</a><button id="theme" aria-label="Toggle theme">${icon("sun-moon")}</button><button id="menu" aria-label="Toggle navigation">${icon("menu")}</button></div>
<button id="search">${icon("search")} Search docs <kbd>⌘ K</kbd></button>
<nav>${nav}</nav></aside>
<main>${articles}</main><section></section></div>
<dialog></dialog></div>
<script>(${startGuide.toString()})();</script>
<span hidden id="docs-ready"></span>
`;
