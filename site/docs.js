import { renderHint } from "./src/services/Hint.ts";
import { mount } from "./src/mount.ts";
import { Examples, exampleTabs, hydrateTabs } from "./src/Tabs.ts";
import { setup } from "./setup.js";
import { guideRouter } from "./docs-route.js";

export function initDocs(root) {
  const $ = (q) => root.querySelector(q),
    all = (q) => [...root.querySelectorAll(q)];
  function selectClient(api) {
    for (const button of all("[data-client]"))
      button.setAttribute("aria-pressed", button.dataset.client === api);
    for (const pre of all("[data-api]")) pre.hidden = pre.dataset.api !== api;
  }
  let client = "Promise";
  try {
    if (localStorage.getItem("docs-client") === "Effect") client = "Effect";
  } catch {}
  function chooseClient(button) {
    const y = button.getBoundingClientRect().top;
    client = button.dataset.client;
    selectClient(client);
    // Earlier examples may change height when all the tabs switch together.
    scrollBy(0, button.getBoundingClientRect().top - y);
    try {
      localStorage.setItem("docs-client", client);
    } catch {}
  }

  const tooltip = document.createElement("div");
  tooltip.id = "code-hint";
  tooltip.role = "tooltip";
  tooltip.hidden = true;
  root.append(tooltip);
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
    renderHint(tooltip, target.dataset.hint);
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
  root.addEventListener("pointerover", (e) => {
    if (e.pointerType === "touch" || tooltip.contains(e.target)) return;
    const target = e.target.closest("[data-hint]");
    if (target) showHint(target);
    else hideHint();
  });
  root.addEventListener("pointerdown", (e) => {
    if (tooltip.contains(e.target)) return;
    const target = e.target.closest("[data-hint]");
    if (target && e.pointerType === "touch") showHint(target);
    else hideHint();
  });
  window.addEventListener(
    "scroll",
    (e) => {
      if (e.target !== tooltip) hideHint();
    },
    true,
  );
  window.addEventListener("resize", hideHint);
  const modal = $("dialog");
  $("#menu").onclick = () => $("nav").classList.toggle("open");
  root.addEventListener("click", (e) => {
    if (!e.target.closest("#menu")) $("nav").classList.remove("open");
    if (e.target.closest("a") || e.target === modal) modal.close();
  });
  $("#theme").onclick = () => {
    const theme = document.body.classList.toggle("dark") ? "dark" : "light";
    try {
      localStorage.setItem("theme", theme);
    } catch {}
  };
  async function copyCode(b) {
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
  }
  const ready = new WeakSet();
  // Runs each time a guide is shown. Its own controls only need setting up once.
  function enhance(article) {
    selectClient(client);
    if (ready.has(article)) return;
    ready.add(article);
    setup(article);
    for (const button of article.querySelectorAll("[data-client]"))
      button.onclick = () => chooseClient(button);
    for (const button of article.querySelectorAll(".copy"))
      button.onclick = () => copyCode(button);
    for (const button of article.querySelectorAll(".run")) {
      let runner;
      button.hidden = false;
      button.onclick = async () => {
        runner ??= import("./src/DocsRunner.ts").then(({ createRunner }) =>
          createRunner(button.closest(".block")),
        );
        hideHint();
        await (await runner).run();
      };
    }
    // One tab stop per snippet. Arrow keys move between its annotated tokens.
    for (const pre of article.querySelectorAll(".block pre")) {
      const tokens = [...pre.querySelectorAll("[data-hint]")];
      if (!tokens.length) continue;
      tokens[0].tabIndex = 0;
      pre.addEventListener("focusin", (e) => {
        if (tokens.includes(e.target)) showHint(e.target);
      });
      pre.addEventListener("focusout", hideHint);
      pre.addEventListener("keydown", (e) => {
        if (e.key === "Escape") hideHint();
        const step =
          e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
        const at = tokens.indexOf(e.target);
        if (!step || at < 0 || !tokens[at + step]) return;
        e.preventDefault();
        e.target.tabIndex = -1;
        tokens[at + step].tabIndex = 0;
        tokens[at + step].focus();
      });
    }
    if (article.dataset.guide === "overview")
      void mount(
        hydrateTabs(
          Examples,
          "example-tabs",
          exampleTabs,
          ({ panel }) => {
            for (const sample of all(".sample"))
              sample.hidden = sample.id !== panel;
          },
          article,
        ),
      );
  }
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
    if (e.key === "Enter" && e.target.matches("input")) {
      e.preventDefault();
      $("#hits a")?.click();
    }
  };
  return guideRouter(root, enhance);
}
