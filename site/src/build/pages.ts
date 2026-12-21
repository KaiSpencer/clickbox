import { App, Routes } from "../App.ts";
import { Router } from "@effect/ui";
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

function* page(path: string, entry: string, body: string) {
  const rendered = yield* render(
    HtmlServer.renderToHtml(App, Router.props(Routes), { static: true }).pipe(
      Effect.provide(Router.static({ routes: Routes, url: "/" + path })),
    ),
  );
  const dir = "dist/pages/" + path;
  mkdirSync(dir, { recursive: true });
  const script = (name: string) => {
    writeFileSync(
      "dist/pages/" + name + ".js",
      name === entry
        ? `import "../../${entry}.js"; import "../../src/client.ts";`
        : `import "../../${name}.js"`,
    );
    return `<script type="module" src="/${name}.js"></script>`;
  };
  writeFileSync(
    dir + "index.html",
    HtmlServer.document(
      `<!doctype html>
<html><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
${path === "docs/" ? '<link rel="expect" href="#docs-ready" blocking="render">' : ""}
${script(entry)}${process.env.VERCEL_ENV === "production" ? script("analytics") : ""}
</head>${body}<div id="app"><!--app-html--></div></body></html>`,
      rendered,
    ),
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

  yield* page(
    "",
    "home",
    home(readFileSync("logo.svg", "utf8"), island("client-tabs", client)) +
      data("frames", frames) +
      "</div>",
  );
  yield* page("docs/", "app", docs);
  yield* page(
    "playground/",
    "playground",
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
