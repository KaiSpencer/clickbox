const $ = (q) => document.querySelector(q),
  all = (q) => [...document.querySelectorAll(q)];
const articles = all("article"),
  modal = $("dialog"),
  input = $("input");
function route() {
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
    active.offsetTop + active.offsetHeight > rail.scrollTop + rail.clientHeight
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
  const links = all("section a");
  const current =
    links
      .filter(
        (a) =>
          document.getElementById(a.hash.slice(1)).getBoundingClientRect().top <
          150,
      )
      .pop() || links[0];
  links.forEach((a) => a.classList.toggle("active", a === current));
}
window.onhashchange = route;
window.onscroll = mark;
route();
$("#menu").onclick = () => $("nav").classList.toggle("open");
document.addEventListener("click", (e) => {
  if (!e.target.closest("#menu")) $("nav").classList.remove("open");
  if (e.target.closest("a") || e.target === modal) modal.close();
});
$("#theme").onclick = () => {
  const theme = document.body.classList.toggle("dark") ? "dark" : "light";
  try {
    localStorage.setItem("theme", theme);
  } catch {}
};
all(".tabs button").forEach(
  (b, i) =>
    (b.onclick = () => {
      all(".tabs button").forEach((t) =>
        t.setAttribute("aria-pressed", t === b),
      );
      all(".sample").forEach((s, j) => (s.hidden = i !== j));
    }),
);
all(".copy").forEach(
  (b) =>
    (b.onclick = async () => {
      const code = b.closest(".block").querySelector("code");
      const original = b.innerHTML;
      try {
        await navigator.clipboard.writeText(code.textContent);
        b.textContent = "Copied";
      } catch {
        window.getSelection().selectAllChildren(code);
        b.textContent = "Selected";
      }
      setTimeout(() => (b.innerHTML = original), 1500);
    }),
);
const index = all("article :is(h1,h2,h3)").map((h) => {
  const page = h.closest("article");
  const navTitle = h.matches("h1")
    ? $("nav a[href='#" + page.id + "']")?.textContent.trim()
    : "";
  let text = h.textContent;
  for (
    let n = h.nextElementSibling;
    n && !n.matches("h1,h2,h3");
    n = n.nextElementSibling
  )
    text += " " + n.textContent;
  return {
    text: text.toLowerCase(),
    navTitle: navTitle?.toLowerCase(),
    label: h.textContent,
    // Several pages share headings such as Limits, so name the page too.
    page: h.matches("h1") ? "" : page.querySelector("h1").textContent,
    hash: h.matches("h1") ? h.closest("article").id : h.id,
  };
});
function results() {
  const hits = $("#hits");
  hits.replaceChildren();
  const query = input.value.trim().toLowerCase();
  const score = (entry) =>
    entry.navTitle === query || entry.label.toLowerCase() === query
      ? 3
      : entry.label.toLowerCase().includes(query) ||
          entry.navTitle?.includes(query)
        ? 2
        : entry.text.includes(query)
          ? 1
          : 0;
  const matches = query
    ? index.filter(score).sort((a, b) => score(b) - score(a))
    : index;
  for (const { label, page, hash } of matches) {
    const a = document.createElement("a");
    a.href = "#" + hash;
    a.textContent = label;
    if (page) {
      const context = document.createElement("small");
      context.textContent = page;
      a.append(context);
    }
    hits.append(a);
  }
  if (!hits.children.length)
    hits.textContent = "No matches. Try “offline” or “imports”.";
  hits.scrollTop = 0;
}
input.oninput = results;
input.onkeydown = (e) => {
  if (e.key === "Enter") $("#hits a")?.click();
};
$("#search").onclick = () => {
  input.value = "";
  results();
  modal.showModal();
  input.focus();
};
document.onkeydown = (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    $("#search").click();
  }
};
