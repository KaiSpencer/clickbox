// Runs in the page before anything loads. Guides used to share /docs/ and
// select a section with its hash, such as /docs/#migrations/supported-sql.
export function redirectOldLinks(ids, moved) {
  const old = location.hash.slice(1);
  const [id, section] = old.split("/");
  const target =
    moved[old] ||
    (id === "overview"
      ? section && "/docs/#" + section
      : ids.includes(id) && "/docs/" + id + (section ? "#" + section : ""));
  if (target) location.replace(target);
}

const guideId = () => location.pathname.split("/")[2] || "overview";

// Each guide has its own page. Links inside the docs swap the article instead
// of loading the whole page again.
export function guideRouter(root, enhance) {
  const main = root.querySelector("main");
  const toc = root.querySelector("section");
  const parts = (from) => ({
    article: from.querySelector("article"),
    toc: [...from.querySelector("section").childNodes],
  });
  const first = parts(root);
  let current = first.article.dataset.guide;
  const guides = new Map([[current, Promise.resolve(first)]]);
  enhance(first.article);

  function load(id) {
    if (!guides.has(id)) {
      const guide = fetch(id === "overview" ? "/docs/" : "/docs/" + id)
        .then((response) => {
          if (!response.ok) throw Error("Guide unavailable");
          return response.text();
        })
        .then((html) =>
          parts(
            new DOMParser()
              .parseFromString(html, "text/html")
              .getElementById("docs"),
          ),
        );
      guide.catch(() => guides.delete(id));
      guides.set(id, guide);
    }
    return guides.get(id);
  }
  function mark() {
    if (!root.isConnected) return;
    const links = [...toc.querySelectorAll("a")];
    const active =
      links.findLast(
        (a) =>
          document
            .getElementById(decodeURIComponent(a.hash.slice(1)))
            ?.getBoundingClientRect().top < 150,
      ) || links[0];
    for (const link of links) link.classList.toggle("active", link === active);
  }
  async function show() {
    const id = guideId();
    if (!root.isConnected) return;
    if (id !== current) {
      let guide;
      try {
        guide = await load(id);
      } catch {
        location.reload();
        return;
      }
      // A newer link may have been followed while this guide loaded.
      if (guideId() !== id || !root.isConnected) return;
      current = id;
      main.replaceChildren(guide.article);
      toc.replaceChildren(...guide.toc);
      enhance(guide.article);
      for (const link of root.querySelectorAll("nav a"))
        link.classList.toggle("active", link.dataset.guide === id);
      const target =
        location.hash && document.getElementById(location.hash.slice(1));
      if (target) target.scrollIntoView();
      else scrollTo(0, 0);
    }
    mark();
  }
  // Start loading as soon as the reader points at a guide.
  root.querySelector("nav").addEventListener("pointerover", (event) => {
    const id = event.target.closest("a")?.dataset.guide;
    if (id) load(id).catch(() => {});
  });
  window.addEventListener("scroll", mark);
  mark();
  return show;
}
