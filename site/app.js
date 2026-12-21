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
function selectClient(api) {
  for (const button of all("[data-client]"))
    button.setAttribute("aria-pressed", button.dataset.client === api);
  for (const pre of all("[data-api]")) pre.hidden = pre.dataset.api !== api;
}
try {
  if (localStorage.getItem("docs-client") === "Effect") selectClient("Effect");
} catch {}
for (const button of all("[data-client]")) {
  button.onclick = () => {
    const y = button.getBoundingClientRect().top;
    selectClient(button.dataset.client);
    // Earlier examples may change height when all the tabs switch together.
    scrollBy(0, button.getBoundingClientRect().top - y);
    try {
      localStorage.setItem("docs-client", button.dataset.client);
    } catch {}
  };
}

const tooltip = document.createElement("div");
tooltip.id = "code-hint";
tooltip.role = "tooltip";
tooltip.hidden = true;
document.body.append(tooltip);
let activeHint;
function hideHint() {
  activeHint?.removeAttribute("aria-describedby");
  activeHint = undefined;
  tooltip.hidden = true;
}
function showHint(target) {
  hideHint();
  activeHint = target;
  target.setAttribute("aria-describedby", tooltip.id);
  window.renderHint(tooltip, target.dataset.hint);
  tooltip.style.left = "8px";
  tooltip.hidden = false;
  const rect = target.getBoundingClientRect();
  tooltip.style.left =
    Math.max(8, Math.min(rect.left, innerWidth - tooltip.offsetWidth - 8)) +
    "px";
  tooltip.style.top =
    (rect.top > tooltip.offsetHeight + 12
      ? rect.top - tooltip.offsetHeight
      : rect.bottom) + "px";
}
document.addEventListener("pointerover", (e) => {
  if (e.pointerType === "touch" || tooltip.contains(e.target)) return;
  const target = e.target.closest("[data-hint]");
  if (target) showHint(target);
  else hideHint();
});
document.addEventListener("pointerdown", (e) => {
  if (tooltip.contains(e.target)) return;
  const target = e.target.closest("[data-hint]");
  if (target && e.pointerType === "touch") showHint(target);
  else hideHint();
});
// One tab stop per snippet. Arrow keys move between its annotated tokens.
for (const pre of all(".block pre")) {
  const tokens = [...pre.querySelectorAll("[data-hint]")];
  if (!tokens.length) continue;
  tokens[0].tabIndex = 0;
  pre.addEventListener("focusin", (e) => {
    if (tokens.includes(e.target)) showHint(e.target);
  });
  pre.addEventListener("focusout", hideHint);
  pre.addEventListener("keydown", (e) => {
    if (e.key === "Escape") hideHint();
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    const at = tokens.indexOf(e.target);
    if (!step || at < 0 || !tokens[at + step]) return;
    e.preventDefault();
    e.target.tabIndex = -1;
    tokens[at + step].tabIndex = 0;
    tokens[at + step].focus();
  });
}
window.addEventListener(
  "scroll",
  (e) => {
    if (e.target !== tooltip) hideHint();
  },
  true,
);
window.addEventListener("resize", hideHint);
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
      const code = b.closest(".block").querySelector("pre:not([hidden]) code");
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
