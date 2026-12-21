const routes = new Map([
  ["/", { selector: "#home", load: () => import("./home.js") }],
  ["/docs/", { selector: "#docs", load: () => import("./app.js") }],
  [
    "/playground/",
    { selector: "#sandbox", load: () => import("./playground.js") },
  ],
]);

function path(url) {
  return url.pathname.replace(/index\.html$/, "").replace(/\/?$/, "/");
}

function page(source, route, init) {
  const root = source.querySelector(route.selector);
  if (!root) throw Error("Missing page content");
  return {
    root,
    init,
    title: source.title,
    canonical: source.querySelector('link[rel="canonical"]').href,
    description: source.querySelector('meta[name="description"]').content,
  };
}

// Each URL is still a standalone HTML page. On a client transition Vite
// loads its module and styles before we move the page into the document.
async function load(key) {
  const route = routes.get(key);
  const [response, module] = await Promise.all([fetch(key), route.load()]);
  if (!response.ok || new URL(response.url).origin !== location.origin)
    throw Error("Page unavailable");
  return page(
    new DOMParser().parseFromString(await response.text(), "text/html"),
    route,
    module.init,
  );
}

export function start(init) {
  let current = page(document, routes.get(path(location)), init);
  const pages = new Map([[path(location), Promise.resolve(current)]]);
  let generation = 0;
  function mount(target) {
    target.ready = Promise.resolve(target.init(target.root));
    return target.ready;
  }
  void mount(current);

  async function visit(url, push) {
    const request = ++generation;
    const key = path(url);
    try {
      if (!pages.has(key)) pages.set(key, load(key));
      const next = await pages.get(key);
      if (request !== generation) return;
      if (push) history.pushState(null, "", url);
      if (next === current) {
        // Hash links stay native. Playground chapters use the query string.
        if (key === "/playground/") (await next.ready)?.();
        return;
      }
      current.root.querySelector("dialog[open]")?.close();
      current.root.replaceWith(next.root);
      current = next;
      document.title = next.title;
      document.querySelector('link[rel="canonical"]').href = next.canonical;
      document.querySelector('meta[name="description"]').content =
        next.description;
      document.body.classList.remove("dark");
      if (key === "/docs/") {
        try {
          const theme =
            localStorage.getItem("theme") ||
            (matchMedia("(prefers-color-scheme: dark)").matches
              ? "dark"
              : "light");
          document.body.classList.toggle("dark", theme === "dark");
        } catch {}
      }
      if (push) scrollTo(0, 0);
      if (next.ready) {
        const sync = await next.ready;
        if (request === generation) sync?.();
      } else await mount(next);
      if (request !== generation) return;
      const focus =
        next.root.querySelector("article:not([hidden]) h1, header, h1") ||
        next.root;
      focus.tabIndex = -1;
      focus.focus({ preventScroll: true });
    } catch {
      if (request !== generation) return;
      if (location.href === url.href) location.reload();
      else location.assign(url.href);
    }
  }
  document.addEventListener("click", (event) => {
    const link = event.target.closest("a[href]");
    if (
      !link ||
      link.target ||
      link.hasAttribute("download") ||
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    const url = new URL(link.getAttribute("href"), document.baseURI);
    if (url.origin !== location.origin || !routes.has(path(url))) return;
    if (path(url) === path(location)) {
      // A native anchor can supersede an in-flight page request.
      generation++;
      return;
    }
    event.preventDefault();
    void visit(url, true);
  });
  window.addEventListener(
    "popstate",
    () => void visit(new URL(location.href), false),
  );
}
