import { renderHint } from "./src/services/Hint.ts";
import { createSqlEditor } from "./src/services/Editor.ts";
import { mount } from "./src/mount.ts";
import { hydrateTabs, Client, clientTabs } from "./src/Tabs.ts";
import "./fonts.css";

import "./home.css";
import "./hint.css";

import { setup } from "./setup.js";

import "./preload.ts";
import { connect } from "./src/services/Worker.ts";
export function init(home) {
  setup(home);
  connect();
  const { frames, clients } = JSON.parse(
    home.querySelector("#frames").textContent,
  );
  const $ = (s) => home.querySelector(s);
  function player(target, titles, render, label) {
    const frame = target.closest(".frame");
    const controls = document.createElement("div");
    controls.className = "timeline";
    controls.setAttribute("role", "group");
    controls.setAttribute("aria-label", label);
    controls.innerHTML =
      '<button class="play-toggle"></button><div class="chapters"><div class="playhead"></div></div>';
    frame.after(controls);
    const toggle = controls.querySelector(".play-toggle");
    const chapters = controls.querySelector(".chapters");
    chapters.style.setProperty("--steps", titles.length);
    const playhead = chapters.querySelector(".playhead");
    const steps = titles.map((title, i) => {
      const step = document.createElement("button");
      step.textContent = title;
      step.onclick = () => seek(i);
      chapters.append(step);
      return step;
    });
    let index = 0,
      paused = matchMedia("(prefers-reduced-motion: reduce)").matches,
      visible = false,
      clock;
    function schedule() {
      toggle.textContent = paused ? "▶" : "Ⅱ";
      toggle.setAttribute("aria-label", paused ? "Play" : "Pause");
      if (!clock) return;
      if (
        visible &&
        !paused &&
        !document.hidden &&
        !frame.querySelector("pre :focus, .inspecting")
      )
        clock.play();
      else clock.pause();
    }
    function seek(i) {
      paused = true;
      show(i);
    }
    function show(i) {
      clock?.cancel();
      index = (i + titles.length) % titles.length;
      steps.forEach((step, j) => {
        step.classList.toggle("complete", j < index);
        if (j === index) step.setAttribute("aria-current", "step");
        else step.removeAttribute("aria-current");
      });
      render(index);
      const keyframes = [index, index + 1].map((n) => ({
        transform: "translateX(" + (100 * n) / titles.length + "%)",
      }));
      clock = playhead.animate(keyframes, {
        duration: 3000,
        fill: "both",
      });
      clock.onfinish = () => show(index + 1);
      schedule();
    }
    new IntersectionObserver(
      ([entry]) => {
        visible = entry.isIntersecting;
        schedule();
      },
      { threshold: 0.35 },
    ).observe(frame);
    document.addEventListener("visibilitychange", schedule);
    frame.addEventListener("inspection", schedule);
    frame.addEventListener("focusin", schedule);
    frame.addEventListener("focusout", () => queueMicrotask(schedule));
    toggle.onclick = () => {
      paused = !paused;
      schedule();
    };
    show(0);
    return {
      stop() {
        paused = true;
        schedule();
        controls.hidden = true;
      },
      reset() {
        controls.hidden = false;
        show(index);
      },
    };
  }
  let sqlEditor;
  const panes = [$("#sql"), $("#ts")];
  const edit = $("#edit"),
    statusLine = $("#diagnostic");
  edit.hidden = false;
  $("#mode").textContent =
    "Edit the SQL to see how the TypeScript types change";
  function highlight(parent, source) {
    let start = 0;
    for (const m of source.matchAll(
      /"[^"\n]*"|\b(?:SELECT|FROM|WHERE|ORDER BY|AS|import|from|const|await|function|return|yield|export|async|type|42n|UInt64|String)\b/g,
    )) {
      const token = document.createElement(
        /^(?:42n|UInt64|String|")/.test(m[0]) ? "i" : "em",
      );
      token.textContent = m[0];
      parent.append(source.slice(start, m.index), token);
      start = m.index + m[0].length;
    }
    parent.append(source.slice(start));
  }
  const tip = $("#type-tip");
  const tsPane = $("#ts");
  const tsInput = $("textarea");
  let active;
  function inspect(span) {
    if (active === span) return;
    active?.classList.remove("inspecting");
    active = span;
    tip.hidden = !span;
    if (span) {
      span.classList.add("inspecting");
      if (span.classList.contains("invalid"))
        tip.textContent = span.dataset.type;
      else renderHint(tip, span.dataset.type);
      const rect = span.getBoundingClientRect();
      tip.style.left =
        Math.max(8, Math.min(rect.left, innerWidth - tip.offsetWidth - 8)) +
        "px";
      const above = rect.top - tip.offsetHeight - 8;
      tip.style.top = (above > 8 ? above : rect.bottom + 8) + "px";
    }
    tsPane.dispatchEvent(new Event("inspection", { bubbles: true }));
  }
  function dismiss() {
    inspect(undefined);
  }
  document.addEventListener("scroll", dismiss, true);
  window.addEventListener("resize", dismiss);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") dismiss();
  });
  function syncMirror() {
    tsPane.scrollLeft = tsInput.scrollLeft;
    tsPane.scrollTop = tsInput.scrollTop;
  }
  tsInput.onscroll = syncMirror;
  function inspectAtPointer(e) {
    const { clientX: x, clientY: y } = e;
    inspect(
      [...tsPane.children].find((el) => {
        if (!el.dataset.type) return false;
        const r = el.getBoundingClientRect();
        return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
      }),
    );
  }
  tsInput.onpointermove = tsInput.onclick = inspectAtPointer;
  tsInput.onpointerleave = tsInput.onblur = dismiss;
  tsInput.onkeyup = (e) => {
    if (!e.key.startsWith("Arrow")) return;
    inspect(
      [...tsPane.querySelectorAll("span")].find((el) => {
        const start = Number(el.dataset.start);
        return (
          start <= tsInput.selectionStart &&
          tsInput.selectionStart <= start + el.textContent.length
        );
      }),
    );
  };
  function display(code, data) {
    dismiss();
    const issue =
      data.error || data.nodes.find((n) => n.type === "error")?.text;
    statusLine.className = issue ? "error" : "";
    statusLine.textContent = issue || "✓  Row = { " + data.row + " }";
    renderTypes(tsPane, code, data);
    if (!tsInput.hidden) syncMirror();
  }
  function renderTypes(pane, code, data) {
    pane.replaceChildren();
    let offset = 0;
    for (const node of (data.nodes || [])
      .filter((n) => n.type === "hover" || n.type === "error")
      .sort((a, b) => a.start - b.start)) {
      if (node.start < offset || !node.length) continue;
      const span = document.createElement("span");
      span.textContent = code.slice(node.start, node.start + node.length);
      span.tabIndex = pane === tsPane && !tsInput.hidden ? -1 : 0;
      if (pane.id === "sql" && span.textContent.toUpperCase() === "SELECT")
        span.classList.add("sql-keyword");
      else if (/^[A-Z]/.test(span.textContent)) span.classList.add("type-name");
      else if (code[node.start + node.length] === "(")
        span.classList.add("method");
      else if (code[node.start + node.length] === ":")
        span.classList.add("property");
      const signature =
        pane.id === "client"
          ? node.text.replace(
              /\{\n    insert:[\s\S]*?\n\}/g,
              "{ insert: …; execute: …; describe: …; stream: …; query: … }",
            )
          : node.text;
      span.dataset.start = node.start;
      span.dataset.type =
        signature +
        (/\bRow\b/.test(signature) && data.row
          ? "\n\ntype Row = { " + data.row + " }"
          : "");
      span.setAttribute(
        "aria-label",
        span.textContent + ", " + span.dataset.type,
      );
      span.onfocus = span.onmouseenter = span.onclick = () => inspect(span);
      span.onblur = span.onmouseleave = dismiss;
      if (node.type === "error") span.className = "invalid";
      highlight(pane, code.slice(offset, node.start));
      pane.append(span);
      offset = node.start + node.length;
    }
    highlight(pane, code.slice(offset));
  }
  const playback = player(
    $("#sql"),
    frames.map((f) => f.caption),
    (i) => {
      const { sql, code, data, sqlNodes } = frames[i];
      renderTypes($("#sql"), sql, { nodes: sqlNodes });
      display(code, data);
    },
    "Typed SQL examples",
  );
  let request = 0,
    debounce;
  function analyze() {
    dismiss();
    tsPane.textContent = tsInput.value;
    const id = ++request;
    clearTimeout(debounce);
    statusLine.textContent = "Checking…";
    statusLine.className = "";
    debounce = setTimeout(async () => {
      const sql = sqlEditor.state.doc.toString(),
        code = tsInput.value;
      try {
        const data = await window.demoRequest({ sql, code });
        if (request === id) {
          display(code, data);
        }
      } catch {
        if (request === id)
          statusLine.textContent =
            "Could not check this edit. Try a shorter example or reload the page.";
      }
    }, 300);
  }
  tsInput.oninput = analyze;
  edit.onclick = () => {
    dismiss();
    const entering = !sqlEditor;
    const host = $("#sql-editor");
    host.hidden = !entering;
    panes[0].hidden = entering;
    tsInput.hidden = !entering;
    $("#sql-hint").textContent = entering ? "Ctrl + Space" : "Hover for types";
    if (entering) {
      playback.stop();
      tsInput.value = tsPane.textContent;
      sqlEditor = createSqlEditor(host, panes[0].textContent, analyze);
      sqlEditor.focus();
      analyze();
    } else {
      request++;
      clearTimeout(debounce);
      sqlEditor.destroy();
      sqlEditor = undefined;
      playback.reset();
    }
    tsPane.setAttribute("aria-hidden", String(entering));
    for (const span of tsPane.querySelectorAll("span"))
      span.tabIndex = entering ? -1 : 0;
    if (entering) syncMirror();
    edit.textContent = entering ? "Exit editor" : "Edit code";
  };
  const backfill = [
    [
      "Batch planning",
      "$ npx clickbox backfill plan totals\n0 / 2 batches · ready to run",
    ],
    [
      "Saved progress",
      "$ npx clickbox backfill run totals --ingestion-paused --batches 1\n1 / 2 batches · paused after the first batch",
    ],
    [
      "Resume and verify",
      "$ npx clickbox backfill resume totals --ingestion-paused\n2 / 2 batches · remaining batch complete, results verified",
    ],
  ];
  player(
    $("#progress"),
    backfill.map(([label]) => label),
    (i) => {
      $("#progress").textContent = backfill[i][1];
    },
    "Backfill examples",
  );
  function selectClient(tab) {
    dismiss();
    const panel = $("#client");
    panel.setAttribute("aria-labelledby", tab.id);
    const { code, data } = clients[tab.id.split("-")[0]];
    renderTypes(panel, code, data);
  }
  selectClient(clientTabs[0]);
  void mount(hydrateTabs(Client, "client-tabs", clientTabs, selectClient));
}
