/// <reference types="@effect/ui/html/HtmlServerViteDocument" />
import { Examples } from "../playground/Examples.ts";
import { document } from "virtual:@effect/ui/document";
import { layerHttp } from "@effect/ui/html/HtmlServerHttp";
import { App, Routes } from "../App.ts";

import { StaticResults } from "../playground/Results.ts";
import { Client, keepEarlyInput } from "../Tabs.ts";
import { typedCode } from "../TypedCode.ts";
import { readFileSync } from "node:fs";
import { HtmlServer } from "@effect/ui/html";
import { Effect } from "effect";
import { Chapters } from "../playground/Chapters.ts";
import { home } from "./home.ts";
import { playground } from "./playground.ts";
import { docs } from "./content.ts";
import { guideIds } from "../guides.ts";

const attribute = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
const data = (id: string, value: unknown) =>
  `<script type="application/json" id="${id}">${JSON.stringify(value, (_, v) => (v instanceof Map ? { $map: [...v] } : v)).replaceAll("<", "\\u003c")}</script>`;

// Constrain the host before combining heterogeneous renders with Effect.all.
const render = (view: Effect.Effect<HtmlServer.Rendered<unknown>>) =>
  Effect.map(view, (rendered) => {
    if (rendered.failures.length)
      throw Error("Site rendering failed", { cause: rendered.failures });
    return rendered;
  });

const { frames, initial, examples } = JSON.parse(
  readFileSync("dist/samples.json", "utf8"),
);
const { client, nav, outputs, choices } = await Effect.runPromise(
  Effect.all({
    client: render(HtmlServer.renderToHtml(Client, {}, { static: true })),
    choices: render(HtmlServer.renderToHtml(Examples, {}, { static: true })),
    outputs: render(
      HtmlServer.renderToHtml(StaticResults, {}, { static: true }),
    ),
    nav: render(HtmlServer.renderToHtml(Chapters, {}, { static: true })),
  }),
);
const island = (
  id: string,
  view: HtmlServer.Rendered<unknown>,
  attributes = "",
) =>
  `<div id="${id}" ${attributes}>${view.html}</div><script type="application/json" id="${id}-state">${HtmlServer.serializeState(view.state)}</script>`;

const bodies = {
  Home:
    home(
      readFileSync("logo.svg", "utf8"),
      island("client-tabs", client, keepEarlyInput),
      typedCode(
        "client",
        frames.clients.promise.code,
        frames.clients.promise.data,
      ),
    ) +
    data("frames", frames) +
    "</div>",
  Playground:
    playground(
      island("outputs", outputs),
      island("chapters", nav),
      island("query-examples", choices),
      attribute(examples[0]!),
    ) +
    data("examples-data", examples) +
    data("initial-sample", initial) +
    "</div>",
};
export const prerender = [
  "/",
  "/docs",
  "/playground",
  ...guideIds.map((id) => "/docs/" + id),
];
export default layerHttp(App, {
  routes: Routes,
  static: true,
  document(rendered) {
    if (rendered.failures.length || !rendered.model)
      throw Error("Could not render site", { cause: rendered.failures });
    const { route } = rendered.model;
    const tag = route._tag;
    const isDocs = tag === "Docs" || tag === "Guide";
    return document({
      ...rendered,
      head:
        rendered.head +
        (isDocs
          ? '<link rel="expect" href="#docs-ready" blocking="render">'
          : ""),
      html:
        (tag === "Guide"
          ? docs(route.params.id)
          : tag === "Docs"
            ? docs("overview")
            : bodies[tag === "Index" ? "Home" : tag]) +
        '<div id="app">' +
        rendered.html +
        "</div>",
    });
  },
});
