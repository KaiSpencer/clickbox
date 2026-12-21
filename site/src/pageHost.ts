import type { Router } from "@effect/ui";

declare const __SITE_ANALYTICS__: boolean;

const modules = {
  "/": () => import("../home.js"),
  "/docs/": () => import("../app.js"),
  "/playground/": () => import("../playground.js"),
};

// Keep the three live page trees so returning to an editor preserves its
// selection, undo stack, pending queries and hydrated components.
type Path = keyof typeof modules;
type Page = {
  root: HTMLElement;
  init: (
    root: HTMLElement,
    router: Router.Router,
  ) => void | (() => void) | Promise<() => void>;
  ready?: Promise<void | (() => void)>;
};

export function pageHost(outlet: HTMLElement, router: Router.Router) {
  const cache = new Map<Path, Promise<Page>>();
  const initial = document.querySelector<HTMLElement>(
    "#home, #docs, #sandbox",
  )!;
  const initialPath =
    initial.id === "home"
      ? "/"
      : initial.id === "docs"
        ? "/docs/"
        : "/playground/";
  async function load(path: Path): Promise<Page> {
    if (path === initialPath)
      return { root: initial, init: (await modules[path]()).init };
    const [response, module] = await Promise.all([
      fetch(path),
      modules[path](),
    ]);
    if (!response.ok || new URL(response.url).origin !== location.origin)
      throw Error("Page unavailable");
    const page = new DOMParser().parseFromString(
      await response.text(),
      "text/html",
    );
    const root = page.querySelector<HTMLElement>("#home, #docs, #sandbox");
    if (!root) throw Error("Missing page");
    return { root, init: module.init };
  }
  return async (path: Path, signal: AbortSignal) => {
    try {
      if (!cache.has(path)) cache.set(path, load(path));
      const page = await cache.get(path)!;
      if (signal.aborted) return;
      if (!outlet.contains(page.root)) {
        outlet.querySelector<HTMLDialogElement>("dialog[open]")?.close();
        document.body.classList.remove("dark");
        if (path === "/docs/") {
          try {
            const theme =
              localStorage.getItem("theme") ||
              (matchMedia("(prefers-color-scheme: dark)").matches
                ? "dark"
                : "light");
            document.body.classList.toggle("dark", theme === "dark");
          } catch {}
        }
        outlet.replaceChildren(page.root);
      }
      if (page.ready) {
        const sync = await page.ready;
        if (!signal.aborted) sync?.();
      } else {
        page.ready = Promise.resolve(page.init(page.root, router));
        await page.ready;
      }
      if (__SITE_ANALYTICS__ && !signal.aborted) {
        const guide = page.root.querySelector("article:not([hidden])");
        const visiblePath = guide ? "/docs/" + guide.id : path;
        void import("../analytics.js").then(({ track }) => track(visiblePath));
      }
    } catch (cause) {
      // Fall back to the static document when a lazy asset fails. Never
      // reload a broken initial page in a loop.
      if (!signal.aborted && path !== initialPath) window.location.reload();
      else if (!signal.aborted) throw cause;
    }
  };
}
