import "../fonts.css";
import "../home.css";
import "../style.css";
import "../playground.css";
import "../hint.css";
import { Router } from "@effect/ui";
import { BrowserRouter, HtmlHydrate } from "@effect/ui/html";
import { Effect, Layer } from "effect";
import { App, Routes } from "./App.ts";

const site = HtmlHydrate.hydrate(
  App,
  Router.props(Routes),
  document.getElementById("app")!,
  JSON.parse(document.getElementById("state")!.textContent!),
);
Layer.launch(
  site.pipe(Layer.provide(BrowserRouter.layer({ routes: Routes }))),
).pipe(Effect.runFork);
