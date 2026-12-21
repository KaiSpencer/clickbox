import "./fonts.css";
import "./navigation.css";
import "./style.css";
import "./setup.js";
import "./preload.ts";
const $ = (q) => document.querySelector(q),
  all = (q) => [...document.querySelectorAll(q)];
const modal = $("dialog");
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
