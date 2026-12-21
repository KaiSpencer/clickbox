import "./fonts.css";
import "./style.css";
import "./setup.js";
import "./preload.ts";
const $ = (q) => document.querySelector(q),
  all = (q) => [...document.querySelectorAll(q)];
const articles = all("article"),
  modal = $("dialog");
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
let search;
$("#search").onclick = async () => {
  search ??= import("./src/Search.ts").then(({ startSearch }) =>
    startSearch(modal),
  );
  await search;
  const input = modal.querySelector("input");
  input.value = "";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  modal.showModal();
  input.focus();
};
modal.onkeydown = (e) => {
  if (e.key === "Enter" && e.target.matches("input")) $("#hits a")?.click();
};
document.onkeydown = (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    $("#search").click();
  }
};
