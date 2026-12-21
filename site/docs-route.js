// Also inlined in standalone docs before deferred modules load.
export function startGuide() {
  const root = document.getElementById("docs");
  const $ = (q) => document.querySelector(q),
    all = (q) => [...document.querySelectorAll(q)];
  const articles = all("article");
  function route() {
    if (!root.isConnected) return;
    const hash = location.hash.slice(1);
    const [id, slug] = hash.split("/");
    // A section can move to another page. Old links still find its heading.
    const target =
      document.getElementById(hash) ||
      (slug && all("article [id]").find((h) => h.id.endsWith("/" + slug)));
    const page =
      target?.closest("article") ||
      articles.find((a) => a.id === id) ||
      articles[0];
    articles.forEach((a) => (a.hidden = a !== page));
    document.title = page.querySelector("h1").innerText + " · Clickbox docs";
    all("nav a").forEach((a) =>
      a.classList.toggle("active", a.hash === "#" + page.id),
    );
    const active = $("nav .active");
    const rail = $("aside");
    if (
      active &&
      active.offsetTop + active.offsetHeight >
        rail.scrollTop + rail.clientHeight
    )
      rail.scrollTop = active.offsetTop - rail.clientHeight / 2;
    else if (active && active.offsetTop < rail.scrollTop) rail.scrollTop = 0;
    const toc = $("section");
    toc.replaceChildren();
    toc.innerText = page.querySelector("h2") ? "On this page" : "";
    for (const h of page.querySelectorAll("h2")) {
      const link = document.createElement("a");
      link.href = "#" + h.id;
      link.innerText = h.innerText;
      toc.append(link);
    }

    if (target && target !== page) target.scrollIntoView();
    else scrollTo(0, 0);
    mark();
  }
  function mark() {
    if (!root.isConnected) return;
    const links = all("section a");
    const current =
      links
        .filter(
          (a) =>
            document.getElementById(a.hash.slice(1)).getBoundingClientRect()
              .top < 150,
        )
        .pop() || links[0];
    links.forEach((a) => a.classList.toggle("active", a === current));
  }
  window.addEventListener("hashchange", route);
  window.addEventListener("scroll", mark);
  route();
  root.showGuide = route;
  return route;
}
