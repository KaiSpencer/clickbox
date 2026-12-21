import { startGuide } from "./docs-route.js";
import { initDocs } from "./docs.js";

// Keep the existing document (and the live SQL editor) across home/docs
// navigation. Only adopt the guide markup, never scripts from the response.
async function loadDocs() {
  const [response, css] = await Promise.all([
    fetch("/docs/"),
    import("./style.css?inline"),
  ]);
  if (!response.ok || new URL(response.url).origin !== location.origin)
    throw Error("Docs unavailable");
  const page = new DOMParser().parseFromString(
    await response.text(),
    "text/html",
  );
  const root = page.getElementById("docs");
  if (!root?.querySelector("article")) throw Error("Missing guides");
  const style = document.createElement("style");
  style.textContent = css.default;
  root.prepend(style);
  return root;
}

export function enableDocs(home) {
  const title = document.title;
  const canonical = document.querySelector('link[rel="canonical"]');
  const homeUrl = canonical.href;
  let pending, docs, route, trigger;
  function showDocs() {
    home.replaceWith(docs);
    canonical.href = new URL("/docs/", homeUrl).href;
    try {
      document.body.classList.toggle(
        "dark",
        (localStorage.getItem("theme") ||
          (matchMedia("(prefers-color-scheme: dark)").matches
            ? "dark"
            : "light")) === "dark",
      );
    } catch {}
    if (!route) {
      initDocs(docs);
      route = startGuide();
    } else route();
    const heading = docs.querySelector("article:not([hidden]) h1");
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
  }
  home.addEventListener("click", async (event) => {
    const link = event.target.closest('a[href^="/docs/"]');
    if (
      !link ||
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    event.preventDefault();
    trigger = link;
    const from = location.href;
    try {
      pending ??= loadDocs();
      docs = await pending;
      if (trigger !== link || !home.isConnected || location.href !== from)
        return;
      history.pushState(null, "", link.href);
      showDocs();
    } catch {
      if (trigger === link && home.isConnected && location.href === from)
        location.assign(link.href);
      else if (location.pathname === "/docs/") location.reload();
    }
  });
  window.addEventListener("popstate", () => {
    if (!docs) return;
    if (location.pathname === "/docs/") {
      if (!docs.isConnected) showDocs();
    } else if (docs.isConnected) {
      docs.querySelector("dialog").close();
      docs.replaceWith(home);
      document.body.classList.remove("dark");
      document.title = title;
      canonical.href = homeUrl;
      trigger.focus({ preventScroll: true });
    }
  });
}
