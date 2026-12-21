import { mount } from "./src/mount.ts";
import { Examples, exampleTabs, hydrateTabs } from "./src/Tabs.ts";
import { setup } from "./setup.js";

export function initDocs(root) {
  setup(root);
  const $ = (q) => root.querySelector(q),
    all = (q) => [...root.querySelectorAll(q)];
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
  void mount(
    hydrateTabs(
      Examples,
      "example-tabs",
      exampleTabs,
      ({ panel }) => {
        for (const sample of all(".sample"))
          sample.hidden = sample.id !== panel;
      },
      root,
    ),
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
    if (e.key === "Enter" && e.target.matches("input")) {
      e.preventDefault();
      $("#hits a")?.click();
    }
  };
}
