import { editorScope } from "./services/EditorScope.ts";
import { Component, Mount, Router } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Schema, Effect, Stream } from "effect";

declare const __SITE_ANALYTICS__: boolean;
type Init = (
  root: HTMLElement,
  router: Router.Router,
) => void | (() => void) | Promise<void | (() => void)>;
const props = { hash: Schema.String, search: Schema.String };

function lazyPage(
  name: string,
  path: string,
  id: string,
  load: () => Promise<{ init: Init }>,
) {
  return Component.lazy(name, async () => {
    const initial = document.getElementById(id);
    const [module, root] = await Promise.all([
      load(),
      initial ??
        // Fetch the guide being opened, not the docs overview.
        markup(
          id === "docs" && /^\/docs\/./.test(location.pathname)
            ? location.pathname
            : path,
          id,
        ),
    ]);
    // A kept page's element mount pauses while hidden. Its hydrated islands
    // and editor state survive until the next visit.
    let ready: Promise<void | (() => void)> | undefined;
    const attach = Mount.makeStream(
      name + "View",
      { args: props },
      (node: HTMLElement, _, changes) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const router = yield* Router.Router;
            // Moving the page drops the focus, which may be inside it already.
            const focused = document.activeElement;
            node.replaceChildren(root);
            if (focused instanceof HTMLElement && root.contains(focused))
              focused.focus({ preventScroll: true });
            yield* editorScope(root);
            const dismiss = () =>
              root.dispatchEvent(new Event("dismiss-hints"));
            const controller = new AbortController();
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => controller.abort()),
            );
            const options = { signal: controller.signal, capture: true };
            if (id !== "docs") {
              window.addEventListener("scroll", dismiss, options);
              window.addEventListener("resize", dismiss, options);
              if (id === "sandbox")
                document.addEventListener("pointerdown", dismiss, options);
            }
            if (id === "docs") {
              try {
                const theme =
                  localStorage.getItem("theme") ||
                  (matchMedia("(prefers-color-scheme: dark)").matches
                    ? "dark"
                    : "light");
                document.body.classList.toggle("dark", theme === "dark");
              } catch {}
            } else document.body.classList.remove("dark");
            return changes.pipe(
              Stream.mapEffect(() =>
                Effect.promise(async () => {
                  const route = router.location().route._tag;
                  const screen =
                    route === "Index"
                      ? "Home"
                      : route === "Guide"
                        ? "Docs"
                        : route;
                  if (screen !== name) return;
                  if (ready) (await ready)?.();
                  else {
                    ready = Promise.resolve(module.init(root, router));
                    await ready;
                  }
                  if (__SITE_ANALYTICS__ && root.isConnected) {
                    const guide = root.querySelector<HTMLElement>("article");
                    void import("../analytics.js").then(({ track }) =>
                      track(guide ? "/docs/" + guide.dataset.guide : path),
                    );
                  }
                }),
              ),
              Stream.drain,
            );
          }),
        ),
    );
    return Html.component({
      name,
      props: Schema.Struct(props),
      model: Schema.Struct({}),
      message: Schema.Never,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) => h.div.onMount(attach(h.props)).children(),
    });
  });
}
async function markup(path: string, id: string) {
  const response = await fetch(path);
  if (!response.ok || new URL(response.url).origin !== location.origin)
    throw Error("Page unavailable");
  const root = new DOMParser()
    .parseFromString(await response.text(), "text/html")
    .getElementById(id);
  if (!root) throw Error("Missing page " + path);
  return document.adoptNode(root);
}
export const Screens = {
  Home: lazyPage("Home", "/", "home", () => import("../home.js")),
  Docs: lazyPage("Docs", "/docs/", "docs", () => import("../app.js")),
  Playground: lazyPage(
    "Playground",
    "/playground/",
    "sandbox",
    () => import("../playground.js"),
  ),
};
