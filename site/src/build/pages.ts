import { Results } from "../playground/Results.ts";
import { Client, Preview } from "../Tabs.ts";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { HtmlServer } from "@effect/ui/html";
import { Effect } from "effect";
import { Chapters } from "../playground/Chapters.ts";
import { home } from "./home.ts";
import { playground } from "./playground.ts";
import { docs } from "./content.ts";
import { examples as demoFrames } from "../../demos.mjs";
import { runtime } from "./runtime.ts";

const attribute = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
const data = (id: string, value: unknown) =>
  `<script type="application/json" id="${id}">${JSON.stringify(value, (_, v) => (v instanceof Map ? { $map: [...v] } : v)).replaceAll("<", "\\u003c")}</script>`;

function page(
  path: string,
  entry: string,
  title: string,
  description: string,
  body: string,
) {
  const url = "https://clickbox.dev/" + path;
  const dir = "dist/pages/" + path;
  mkdirSync(dir, { recursive: true });
  const script = (name: string) => {
    writeFileSync(
      "dist/pages/" + name + ".js",
      name === entry
        ? `import { start } from "../../navigation.js"; import { init } from "../../${entry}.js"; start(init);`
        : `import "../../${name}.js"`,
    );
    return `<script type="module" src="/${name}.js"></script>`;
  };
  writeFileSync(
    dir + "index.html",
    `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><link rel="canonical" href="${url}">
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<meta name="description" content="${attribute(description)}">
<meta property="og:title" content="${attribute(title)}">
<meta property="og:description" content="${attribute(description)}">
<meta property="og:type" content="website"><meta property="og:url" content="${url}">
<meta name="twitter:card" content="summary">
${path === "docs/" ? '<link rel="expect" href="#docs-ready" blocking="render">' : ""}
${script(entry)}${process.env.VERCEL_ENV === "production" ? script("analytics") : ""}
</head>${body}</body></html>`,
  );
}

// Constrain the host before combining heterogeneous renders with Effect.all.
const render = (view: Effect.Effect<HtmlServer.Rendered<unknown>>) =>
  Effect.map(view, (rendered) => {
    if (rendered.failures.length)
      throw Error("Site rendering failed", { cause: rendered.failures });
    return rendered;
  });

export const generate = Effect.gen(function* () {
  const {
    client,
    preview,
    nav,
    outputs,
    frames,
    runtimeData: { initial, examples },
  } = yield* Effect.all(
    {
      client: render(HtmlServer.renderToHtml(Client, {}, { static: true })),
      preview: render(HtmlServer.renderToHtml(Preview, {}, { static: true })),
      outputs: render(HtmlServer.renderToHtml(Results, {}, { static: true })),
      nav: render(HtmlServer.renderToHtml(Chapters, {}, { static: true })),
      frames: Effect.tryPromise(() => demoFrames()),
      runtimeData: Effect.tryPromise(() => runtime()),
    },
    { concurrency: "unbounded" },
  );

  const island = (id: string, view: HtmlServer.Rendered<unknown>) =>
    `<div id="${id}">${view.html}</div><script type="application/json" id="${id}-state">${HtmlServer.serializeState(view.state)}</script>`;

  page(
    "",
    "home",
    "Clickbox · ClickHouse for TypeScript",
    "The ClickHouse toolbox for TypeScript. Import .sql files with inferred types, check queries offline, and manage schemas, migrations and backfills in native SQL.",
    home(readFileSync("logo.svg", "utf8"), island("client-tabs", client)) +
      data("frames", frames) +
      "</div>",
  );
  page(
    "docs/",
    "app",
    "Clickbox docs",
    "Guides and reference for Clickbox: typed SQL imports, query checks, migrations and backfills for ClickHouse and TypeScript.",
    docs,
  );
  page(
    "playground/",
    "playground",
    "Playground · Clickbox",
    "Edit ClickHouse SQL in your browser and watch the TypeScript types change. Try typed queries, schema migrations and resumable backfills.",
    playground(
      island("preview-tabs", preview),
      island("outputs", outputs),
      island("chapters", nav),
      attribute(examples[0]!),
    ) +
      data("examples-data", examples) +
      data("initial-sample", initial) +
      "</div>",
  );
});
