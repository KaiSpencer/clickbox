/// <reference types="vite/client" />
/// <reference types="@effect/ui/html/MarkdownContent" />
import hljs from "highlight.js";
import { readFileSync } from "node:fs";
import { pagePath, pages } from "./guides.ts";
import { slug } from "../guides.ts";
import { Examples, earlyTabs } from "../Tabs.ts";
import { redirectOldLinks } from "../../docs-route.js";
import { asset } from "./assets.ts";

import { Html, HtmlServer, Markdown } from "@effect/ui/html";
import { Effect, Schema, Option } from "effect";
const documents = import.meta.glob<
  Parameters<typeof Markdown.decodeDocument>[0]
>("../../../docs/*.md", { eager: true, import: "default" });
const read = (p: string) => readFileSync(p, "utf8");
export const icon = (n: string) => {
  const svg = read(asset("lucide-static", "icons/" + n + ".svg"));
  return svg.slice(svg.indexOf("<svg"));
};
export const repo = "https://github.com/KaiSpencer/clickbox";
import { samples, examples } from "./docs-examples.ts";
const snippets = new Map<string, string>(
  JSON.parse(read("dist/snippets.json")),
);
const copy =
  '<button aria-label="Copy code" class="copy">' + icon("copy") + "</button>";
// Shown once the page's script can handle it.
const run = `<button class="run" hidden>${icon("play")} Run</button>`;
const labels: Record<string, string> = {
  sh: "Terminal",
  text: "Output",
  sql: "SQL",
  ts: "TypeScript",
  js: "JavaScript",
  json: "JSON",
};
// A fence such as `text Usage` names its own label after the language. `sql Run`
// adds a button that runs the query on the playground's sample tables.
function block(text: string, info = "", label?: string) {
  const [lang = "", ...title] = info.split(" ");
  const runs = lang === "sql" && title[0] === "Run";
  label ??= (!runs && title.join(" ")) || labels[lang] || lang;
  const html =
    snippets.get(text) ??
    hljs.highlight(text, {
      language: hljs.getLanguage(lang) ? lang : "plaintext",
    }).value;
  return `<div class="block"><header>${label}${runs ? run : ""}${copy}</header><pre><code>${html}</code></pre></div>`;
}
const tabs = await Effect.runPromise(
  HtmlServer.renderToHtml(Examples, {}, { static: true }),
);
if (tabs.failures.length)
  throw Error("Example tabs failed", { cause: tabs.failures });
function clients(promise: string, effect: string, label = "TypeScript") {
  return `<div class="block"><header><div class="client-tabs" role="group" aria-label="Client API"><button data-client="Promise" aria-pressed="true">Promise</button><button data-client="Effect" aria-pressed="false">Effect</button></div><span>${label}</span>${copy}</header><pre data-api="Promise"><code>${snippets.get(promise)}</code></pre><pre data-api="Effect" hidden><code>${snippets.get(effect)}</code></pre></div>`;
}
const demo = samples
  .map(([sql, promise, effect], i) => {
    const [path, , , row] = examples[i]!;
    const file = path.split("/").pop() + ".sql";
    return `<div class="sample" role="tabpanel" aria-labelledby="example-tab-${i}" id="sample-${i}" ${i ? "hidden" : ""}>${block(sql.text, "sql Run", icon("database") + file)}${clients(promise.text, effect.text, "<b>TS</b> app.ts")}<div class="result">Illustrative row type <code>{ ${row} }</code></div></div>`;
  })
  .join("");
const servers = JSON.parse(read("../compatibility.json"));
const version = JSON.parse(read("../packages/clickbox/package.json")).version;
const command = "npm install -D clickbox-cli";
export const installActions = (cta = "") => `<div class="install">
<button data-setup="command" aria-label="Copy install command"><span>$</span><code>${command}</code>${icon("copy")}</button>
${cta}
<button data-setup="agent">${icon("bot")} Copy agent prompt ${icon("copy")}</button>
</div>`;
const overview = `<h1>Clickbox</h1><p class="lead">The ClickHouse toolbox I always wanted.</p>
<p>Write ClickHouse queries and table definitions in plain SQL. Clickbox gives your queries TypeScript types, finds broken ones before you deploy and writes your migrations.</p>
<div class="actions"><a href="/docs/getting-started">Quickstart ${icon("arrow-right")}</a><a href="${repo}">${icon("github")} GitHub</a></div>
${installActions()}
<h2 id="examples">Typed SQL imports</h2>
<div class="demo"><div id="example-tabs">${tabs.html}</div>${earlyTabs}<script type="application/json" id="example-tabs-state">${HtmlServer.serializeState(tabs.state)}</script>${demo}</div>
<p><a href="/docs/imports">Set up typed imports</a> · <a href="/docs/clients">Promise and Effect clients</a> · <a href="/docs/inserts">Bulk inserts</a></p>
<h2 id="check">Check a query</h2><p>With Node 24+ and <code>CLICKBOX_URL</code> set to your database, check a folder of SQL files in a trusted project.</p>${block("npm install -D clickbox-cli\nnpx clickbox check --live queries", "sh", "Terminal")}
<p><a href="/docs/checks">Check queries offline and in CI →</a></p>
<h2 id="schema">Manage your schema</h2><p>Keep your tables in native SQL. <a href="/docs/migrations">Generate and preview migrations</a> before you apply them, <a href="/docs/checks#preview-a-schema-change">see which queries a change affects</a>, then <a href="/docs/backfills">backfill materialized views</a> in resumable batches.</p>
<h2 id="requirements">Requirements</h2><p>Node.js 24 or later and TypeScript 7.1 for typed imports. Clickbox supports <a href="/docs/getting-started#clickhouse-compatibility">ClickHouse Server ${servers.minimum} through ${servers.testedThrough}</a> and ClickHouse Cloud. These docs describe version ${version}. See the <a href="${repo}/blob/main/packages/clickbox/CHANGELOG.md">changelog</a> for what changed.</p>`;
const articles = new Map<string, { html: string; toc: string }>();
const callouts = { NOTE: "info", TIP: "lightbulb", WARNING: "triangle-alert" };
const anchors = new Set<string>();
const links: [string, string][] = [];
// Page elements that a heading must not share an id with.
const reserved =
  /^(app|docs|docs-ready|state|theme|menu|search|hits|code-hint)$/;
for (const [i, [id, title, , , markdown]] of pages.entries()) {
  anchors.add(id);
  let body = overview;
  if (markdown) {
    const ids = new Set<string>();
    const source = documents["../../../docs/" + id + ".md"];
    const code: string[] = [];
    let promise: string | undefined;
    const Guide = Html.component({
      name: "Guide",
      model: Schema.Struct({}),
      message: Schema.Never,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div(
          Markdown.view(h, Markdown.decodeDocument(source!), {
            views: {
              CodeBlock: (h, node) => {
                const info = [
                  Option.getOrElse(node.language, () => ""),
                  Option.getOrElse(node.meta, () => ""),
                ]
                  .join(" ")
                  .trim();
                const text = node.value.trimEnd();
                if (info === "ts Promise") {
                  if (promise) throw Error("Missing Effect example in " + id);
                  promise = text;
                  return h.text("");
                }
                if ((info === "ts Effect") !== Boolean(promise))
                  throw Error("Unpaired client example in " + id);
                const index =
                  code.push(
                    promise ? clients(promise, text) : block(text, info),
                  ) - 1;
                promise = undefined;
                return h.pre.attr("data-fence", String(index)).children();
              },
            },
          }),
        ),
    });
    const rendered = await Effect.runPromise(
      HtmlServer.renderToHtml(Guide, {}),
    );
    if (promise) throw Error("Missing Effect example in " + id);
    if (rendered.failures.length)
      throw Error("Guide failed: " + id, { cause: rendered.failures });
    body = rendered.html
      .replace(/<!--.*?-->/gs, "")
      .replace(/^<div>|<\/div>$/g, "")
      .replace(/<pre data-fence="(\d+)"><\/pre>/g, (_, i) => code[Number(i)]!)
      .replace(/<h([1-6])>(.*?)<\/h\1>/gs, (_, depth, label) => {
        if (depth === "1") return `<h1>${label}</h1>`;
        const anchor = slug(label.replace(/<[^>]*>/g, ""));
        if (ids.has(anchor) || reserved.test(anchor))
          throw Error(`docs/${id}.md needs a different heading for ${label}`);
        ids.add(anchor);
        anchors.add(id + "#" + anchor);
        return `<h${depth} id="${anchor}">${label}</h${depth}>`;
      })
      .replace(
        /<blockquote><p>\[!(NOTE|TIP|WARNING)\]\s*(.*?)<\/blockquote>/gs,
        (_, kind, text) =>
          `<div class="callout ${kind.toLowerCase()}">${icon(callouts[kind as keyof typeof callouts])}<div><p>${text}</div></div>`,
      )
      .replace(/href="([^"]+)"/g, (_, path) => {
        if (path.startsWith("https://clickbox.dev/playground/"))
          return `href="${path.slice("https://clickbox.dev".length)}"`;
        if (/^https?:/.test(path)) return _;
        const [name, anchor] = path.split("#");
        const target = name ? name.replace(/\.md$/, "") : id;
        if (pages.some(([key]) => key === target)) {
          const hash = anchor ? "#" + anchor : "";
          links.push([id, target + hash]);
          return `href="${name ? pagePath(target) : ""}${hash}"`;
        }
        return `href="${new URL(path, repo + "/blob/main/docs/")}"`;
      });
  }
  if (id === "getting-started")
    body = body.replace("</p>", () => "</p>" + installActions());
  const toc = [...body.matchAll(/<h2 id="([^"]+)">(.*?)<\/h2>/gs)]
    .map(([, anchor, label]) => `<a href="#${anchor}">${label}</a>`)
    .join("");
  const html = `<article data-guide="${id}"><div class="crumb">Docs ${icon("chevron-right")} ${title}<a href="${repo}/blob/main/${markdown ? "docs/" + id + ".md" : "README.md"}">${icon("file-text")} Source</a></div>${body}<footer>${[
    i - 1,
    i + 1,
  ]
    .filter((j) => pages[j])
    .map(
      (j) =>
        `<a href="${pagePath(pages[j]![0])}">${j < i ? "← " : ""}${pages[j]![1]}${j > i ? " →" : ""}</a>`,
    )
    .join("")}</footer></article>`;
  articles.set(id, { html, toc: toc && "On this page" + toc });
}
// A link to a renamed heading would otherwise land on the top of the page.
const broken = links.filter(([, href]) => !anchors.has(href));
if (broken.length)
  throw Error(
    "Broken docs links:\n" +
      broken.map(([from, href]) => "  " + from + " → " + href).join("\n"),
  );
// Apply a saved or system dark theme before the first paint.
const moved = {
  "migrations/adopt-an-existing-database": "/docs/existing-database",
  "migrations/detect-and-repair-drift": "/docs/drift",
  "migrations/try-it-in-the-playground":
    "/docs/checks#try-it-in-the-playground",
  "cli/define-a-workload": "/docs/benchmarks#write-a-benchmark",
  "cli/run-comparisons": "/docs/benchmarks#compare-two-versions",
  "cli/github-actions": "/docs/benchmarks#run-on-pull-requests",
  "backfills/run-a-bounded-backfill":
    "/docs/backfills#fill-a-materialized-view",
  ...Object.fromEntries(
    ["existing-database", "recovery", "migration-reference"].flatMap((page) =>
      [...anchors]
        .filter((anchor) => anchor.startsWith(page + "#"))
        .map((anchor) => [
          "migrations/" + anchor.slice(page.length + 1),
          "/docs/" + anchor,
        ]),
    ),
  ),
};
const redirect = `<script>(${redirectOldLinks.toString()})(${JSON.stringify(pages.map(([id]) => id))},${JSON.stringify(moved)})</script>`;
const sidebar = (current: string) =>
  pages
    .map(
      ([id, title, symbol, group]) =>
        (group ? "<strong>" + group + "</strong>" : "") +
        `<a href="${pagePath(id)}" data-guide="${id}"${id === current ? ' class="active"' : ""}>${icon(symbol)}${title}</a>`,
    )
    .join("");
export const docs = (
  id: string,
) => `${id === "overview" ? redirect : ""}<script>try{if((localStorage.getItem("theme")||(matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light"))==="dark")document.body.classList.add("dark")}catch{}</script>
<div id="docs"><div class="layout"><aside><div class="brand"><a href="/"><span>${icon("box")}</span>Clickbox</a><a class="version" href="${repo}/blob/main/packages/clickbox/CHANGELOG.md" title="Changelog">v${version}</a><button id="theme" aria-label="Toggle theme">${icon("sun-moon")}</button><button id="menu" aria-label="Toggle navigation">${icon("menu")}</button></div>
<button id="search">${icon("search")} Search docs <kbd>⌘ K</kbd></button>
<nav>${sidebar(id)}</nav></aside>
<main>${articles.get(id)!.html}</main><section>${articles.get(id)!.toc}</section></div>
<dialog></dialog></div>
<span hidden id="docs-ready"></span>
`;
