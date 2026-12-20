import { initialBindings, previewCode, previewTypes } from "./preview-code.js";
import { applyScenario } from "./sample/scenarios.mjs";
const $ = (id) => document.getElementById(id);
const examples = window.examples;
const defaults = {
  ...initialBindings,
  id: "8",
  name: "delivered",
  environment: "prod",
  thresholdMs: "50",
  accountId: "42",
  limit: "20",
};
const el = (tag, text) => {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
};
let tables = new Map(),
  selected = "events",
  revision = 0,
  debounce;
const history = [];
const drafts = new Map();
const choices = [...document.querySelectorAll("#examples button")];
let activeExample = 0;
function showChoice(index, title) {
  activeExample = index;
  choices.forEach((button, i) =>
    button.setAttribute("aria-pressed", i === index),
  );
  document.querySelector("#query h1").textContent = title;
  output("results");
}
let originalQuery = examples[0];
let queryTable = "events",
  inferred;
const editor = window.createSqlEditor($("editor"), examples[0], () => {
  drafts.set(activeExample ?? queryTable, sql());
  clearTimeout(debounce);
  revision++;
  checking();
  $("tip").textContent = "Run the query to refresh the results after editing.";
  $("restore").disabled = sql() === originalQuery;
  debounce = setTimeout(() => check(), 240);
});
const sql = () => editor.state.doc.toString();
const values = () =>
  Object.fromEntries(
    [...$("params").querySelectorAll("input")].map((i) => [i.name, i.value]),
  );
window.engineStatus = (status) => {
  $("status").textContent = status === "Ready" ? "Ready" : "Starting…";
  $("status").classList.toggle("ok", status === "Ready");
};
$("reset").onclick = () => location.reload();
function paint(target, text) {
  const node = $(target);
  node.classList.remove("error");
  node.replaceChildren();
  for (const token of text.split(
    /(\b(?:type|import|from|const|await|declare|ALTER|TABLE|ADD|COLUMN|RENAME|TO|INSERT|INTO|SELECT|FROM|WHERE|AND|bigint|string|number|boolean|UInt64|String|Bool|Date|readonly)\b)/g,
  )) {
    const span = el("span", token);
    if (/^(?:type|import|from|const|await|declare|[A-Z]+)$/.test(token))
      span.className = "kw";
    else if (/^(?:[a-z]+|UInt64|String|Bool|Date)$/.test(token))
      span.className = "ty";
    node.append(span);
  }
}
function error(target, message) {
  $(target).textContent = message;
  $(target).classList.add("error");
}
function grid(id, data, keys, types = new Map(), highlight) {
  const table = el("table", "");
  const head = table.createTHead().insertRow();
  for (const key of keys) {
    const th = el("th", key);
    if (types.has(key)) th.append(el("small", types.get(key)));
    if (key === highlight) th.className = "highlight";
    head.append(th);
  }
  for (const row of data) {
    const tr = table.insertRow();
    for (const key of keys) {
      const td = tr.insertCell();
      td.textContent = row[key] ?? "NULL";
      if (key === highlight) td.className = "highlight";
    }
  }
  $(id).replaceChildren(table);
}
function output(id) {
  for (const b of document.querySelectorAll("[data-output]")) {
    const on = b.dataset.output === id;
    b.setAttribute("aria-pressed", on);
    $(b.dataset.output).hidden = !on;
  }
  $("count").hidden = id !== "results";
}
for (const b of document.querySelectorAll("[data-output]"))
  b.onclick = () => output(b.dataset.output);
function select(name) {
  selected = name;
  $("tables").replaceChildren(
    ...[...tables.keys()].map((k) => new Option(k, k)),
  );
  $("tables").value = queryTable;
  const t = tables.get(queryTable);
  $("fields").replaceChildren();
  for (const [key, type] of t.columns) {
    const field = el("span", key + " ");
    field.append(el("em", type));
    $("fields").append(field);
  }
  $("sourceCount").textContent = t.total > 50 ? "50 of " + t.total : t.total;
  grid(
    "contents",
    t.data,
    t.columns.map((c) => c[0]),
    new Map(t.columns),
  );
}
$("tables").onchange = () => {
  queryTable = $("tables").value;
  select(queryTable);
  originalQuery =
    queryTable === "events" ? examples[0] : "SELECT *\nFROM " + queryTable;
  showChoice(
    queryTable === "events" ? 0 : null,
    queryTable === "events" ? "Typed query results" : "Query " + queryTable,
  );
  replace(editor, drafts.get(activeExample ?? queryTable) ?? originalQuery);
  clearTimeout(debounce);
  check(true);
};
const tooltip = $("typeHint");
let annotation = 0;
function hideHint() {
  tooltip.hidden = true;
}
function clearHints() {
  annotation++;
  hideHint();
}
window.addEventListener("scroll", hideHint, true);
window.addEventListener("resize", hideHint);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") hideHint();
});
document.addEventListener("pointerdown", hideHint);
function bindHint(span, hint) {
  span.tabIndex = 0;
  span.setAttribute("aria-describedby", "typeHint");
  span.onmouseenter =
    span.onfocus =
    span.onclick =
      () => {
        window.renderHint(tooltip, hint);
        tooltip.hidden = false;
        const pos = span.getBoundingClientRect();
        tooltip.style.left =
          Math.max(
            10,
            Math.min(pos.left, innerWidth - tooltip.offsetWidth - 10),
          ) + "px";
        tooltip.style.top =
          (pos.top > tooltip.offsetHeight + 12
            ? pos.top - tooltip.offsetHeight - 8
            : pos.bottom + 8) + "px";
      };
  span.onmouseleave = span.onblur = hideHint;
}
function decorate(target, text, tokens, offset) {
  const fragment = document.createDocumentFragment();
  let at = 0;
  for (const token of tokens) {
    const start = token.start - offset,
      end = token.end - offset;
    if (start < at || end > text.length) continue;
    fragment.append(text.slice(at, start));
    const span = el("span", text.slice(start, end));
    span.className = token.style;
    if (token.hint) bindHint(span, token.hint);
    fragment.append(span);
    at = end;
  }
  fragment.append(text.slice(at));
  $(target).replaceChildren(fragment);
}
async function renderImport(initialTokens) {
  clearHints();
  const id = annotation;
  const code = previewCode(inferred, values());
  const types = $("types").textContent;
  const tokens =
    initialTokens ??
    (await send({
      action: "annotate",
      code: code + "\n" + types,
      declaration: inferred.text,
    }));
  if (id !== annotation) return;
  if (!Array.isArray(tokens)) {
    $("importCode").textContent = code;
    $("typeStatus").textContent = "Hints unavailable";
    return;
  }
  decorate("importCode", code, tokens, 0);
  decorate("types", types, tokens, code.length + 1);
  $("typeStatus").textContent = matchMedia("(hover: hover)").matches
    ? "Hover for types"
    : "Tap for types";
}
async function send(payload) {
  try {
    return await window.demoRequest(payload);
  } catch (e) {
    return { error: e.message };
  }
}
// Start the delay after the editor debounce. Fast checks keep the last
// preview on screen. A visible placeholder gets time to register.
async function queryRequest(payload, id) {
  const results = $("results");
  results.ariaBusy = "true";
  let shown;
  const timer = setTimeout(() => {
    if (id !== revision) return;
    shown = performance.now();
    if (!payload.action) {
      $("typeStatus").textContent = "Checking…";
      $("query").classList.add("checking");
    }
    $("count").textContent = payload.action ? "Running…" : "Checking…";
    if (results.classList.contains("pending")) return;
    const height = results.getBoundingClientRect().height;
    results.style.minHeight = height ? height + "px" : "";
    results.classList.remove("error");
    results.replaceChildren();
    results.classList.add("pending");
  }, 180);
  const response = await send(payload);
  clearTimeout(timer);
  if (shown !== undefined && id === revision) {
    const remaining = 200 - (performance.now() - shown);
    if (remaining > 0)
      await new Promise((resolve) => setTimeout(resolve, remaining));
  }
  return response;
}
function finishResults() {
  $("results").ariaBusy = "false";
  $("results").classList.remove("pending", "error");
}
function idleResults(message) {
  const results = $("results");
  const height = results.getBoundingClientRect().height;
  if (height) results.style.minHeight = height + "px";
  finishResults();
  results.replaceChildren(el("p", message));
  $("count").textContent = "";
}
function setPreviewBusy(busy) {
  for (const id of ["importCode", "types", "params"]) {
    $(id).inert = busy;
    $(id).ariaBusy = String(busy);
  }
}
function checking() {
  clearHints();
  $("run").disabled = true;
  setPreviewBusy(true);
  $("results").ariaBusy = "true";
}
async function check(auto = false, sample) {
  const id = ++revision;
  if (!sample) checking();
  const info = sample?.info ?? (await queryRequest({ sql: sql() }, id));
  if (id !== revision) return;
  const source = [...sql().matchAll(/\b(?:from|into)\s+(\w+)/gi)]
    .map((m) => m[1])
    .find((k) => tables.has(k));
  if (source && source !== queryTable) {
    queryTable = source;
    if (activeExample === null) drafts.set(source, sql());
    if (!$("query").hidden) select(source);
  }
  $("query").classList.remove("checking");
  setPreviewBusy(false);
  const previous = auto ? {} : values();
  inferred = info;
  if (info.error) {
    $("typeStatus").textContent = "Check failed";
    clearHints();
    $("importCode").textContent = "";
    idleResults("Fix the SQL error to run this query.");
    error("types", info.error);
    $("count").textContent = "Check failed";
    $("params").replaceChildren();
    return;
  }
  paint("types", previewTypes(info));
  $("params").replaceChildren();
  for (const [name, type] of info.types) {
    const label = el("label", name + " · " + type);
    const input = el("input", "");
    input.name = name;
    input.value =
      previous[name] ??
      (examples.indexOf(sql()) === 3
        ? "9007199254740993"
        : Object.hasOwn(defaults, name)
          ? defaults[name]
          : "");
    input.oninput = () => {
      if (inferred?.paramTypes) renderImport();
      revision++;
      $("run").disabled = info.kind === "insert";
      idleResults(
        info.kind === "command"
          ? "Insert a row to see the outcome."
          : "Run the query to see updated results.",
      );
    };
    label.append(input);
    $("params").append(label);
  }
  const hints = renderImport(sample?.tokens);
  $("run").disabled = info.kind === "insert";

  $("runLabel").textContent =
    info.kind === "command"
      ? "Insert row"
      : info.kind === "insert"
        ? "RowBinary client required"
        : "Run query ↵";
  if (auto && info.kind === "query") await execute(sample?.result);
  else
    idleResults(
      info.kind === "command"
        ? "Insert a row to see the outcome."
        : info.kind === "insert"
          ? "Bulk inserts require a RowBinary client."
          : "Run the query to see updated results.",
    );
  await hints;
}
async function execute(initialResult) {
  if ($("run").disabled) return;
  const id = ++revision;
  $("run").disabled = true;
  output("results");
  if (inferred.kind === "command") $("params").inert = true;
  if ($("results").classList.contains("pending"))
    $("count").textContent = "Running…";
  const r =
    initialResult ??
    (await queryRequest({ action: "run", sql: sql(), bindings: values() }, id));
  if (r.updated) {
    tables = r.tables;
    queryTable = r.updated;
    select(r.updated);
  }
  if (revision !== id) return;
  $("run").disabled = false;
  $("params").inert = false;
  finishResults();
  $("results").style.minHeight = "";
  if (r.error) {
    $("count").textContent = "Failed";
    error("results", r.error);
    return;
  }
  $("count").textContent = r.updated
    ? "1 row inserted"
    : r.data.length + " " + (r.data.length === 1 ? "row" : "rows");
  if (r.data.length)
    grid(
      "results",
      r.data,
      [...inferred.columns.keys()],
      inferred.rowTypes,
      sql().match(/\bAS\s+(\w+)/i)?.[1],
    );
  else
    $("results").replaceChildren(
      el(
        "pre",
        $("runLabel").textContent === "Insert row"
          ? "Row inserted. Open Source rows to inspect the table."
          : "No matching rows.",
      ),
    );
}
$("restore").onclick = () => {
  replace(editor, originalQuery);
  clearTimeout(debounce);
  check(true);
};
$("run").onclick = () => execute();
document.onkeydown = (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !$("query").hidden) {
    e.preventDefault();
    execute();
  }
};
choices.forEach((button, index) => {
  button.onclick = () => {
    if (activeExample === index) return;
    showChoice(
      index,
      index === 0 ? "Typed query results" : button.textContent.trim(),
    );
    queryTable = index === 3 ? "boundaries" : index === 5 ? "spans" : "events";
    originalQuery = examples[index];
    replace(editor, drafts.get(index) ?? originalQuery);
    clearTimeout(debounce);
    $("tip").textContent = [
      "Rename label in the SQL and watch the row type change.",
      "Change workspaceId to count events for another workspace.",
      "Join events with boundaries and inspect the inferred row.",
      "Try 9007199254740993 to see how bigint preserves the ID.",
      "Set the values, insert a row, then check Source rows.",
      "Widen spans.duration_ms in chapter 02 and apply it, then run this again.",
    ][index];
    select(queryTable);
    check(true);
  };
});
const chapters = [...document.querySelectorAll("nav [data-demo]")];
function showChapter(button) {
  if (!$(button.dataset.view).hidden) return;
  hideHint();
  for (const other of chapters) {
    other.setAttribute("aria-pressed", button === other);
    $(other.dataset.view).hidden = other !== button;
  }
  if (!$("migration").hidden) {
    fileView?.requestMeasure();
    callerView?.requestMeasure();
  }
  if (!$("backfill").hidden) batchEditor.requestMeasure();
  if (!$("query").hidden) {
    if (selected !== queryTable) select(queryTable);
    editor.requestMeasure();
  }
}
function syncChapter() {
  const url = new URL(location.href);
  const demo = url.searchParams.get("demo");
  // `impact` opens chapter 02 on its Impact tab.
  const chapter = chapters.find(
    (button) =>
      button.dataset.demo === (demo === "impact" ? "migrations" : demo),
  );
  if (demo === "impact") selectTab(tabs[0]);
  if (!chapter && demo !== null) {
    url.searchParams.set("demo", chapters[0].dataset.demo);
    window.history.replaceState(null, "", url);
  }
  showChapter(chapter ?? chapters[0]);
}
for (const button of chapters) {
  button.onclick = () => {
    const url = new URL(location.href);
    if (!$(button.dataset.view).hidden) return;
    url.searchParams.set("demo", button.dataset.demo);
    window.history.pushState(null, "", url);
    showChapter(button);
  };
}
function replace(view, insert) {
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert } });
}
// Chapter 02. Every status, type, statement, risk and diagnostic shown here
// comes from a worker response. Edits overlay the saved project.
let saved = {},
  choice = {},
  result,
  resultRequest,
  phase = "current",
  previewSeq = 0,
  previewTimer,
  openPath = "schema/spans.sql",
  fileView,
  callerView,
  showUnchanged = false,
  guideStep;
const edits = new Map();
const expanded = new Set();
const text = (path) => (edits.has(path) ? edits.get(path) : saved[path]);
const callerOf = (path) => path.replace(/\.sql$/, ".ts");
const exists = (path) => text(path) !== undefined;
function node(tag, className, ...children) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  n.append(...children.filter((c) => c !== undefined && c !== null));
  return n;
}
const code = (value) => node("code", "", value);
const kindIcons = [...$("kinds").content.children];
const kinds = {
  query: ["Query", 0],
  command: ["Single insert", 1],
  insert: ["Bulk insert", 2],
};
function kindLabel(contract) {
  const kind = [contract.after, contract.before].find((c) => c?.kind)?.kind;
  const [label, icon] = kinds[kind] ?? ["SQL file", 3];
  return node("span", "kind", kindIcons[icon].cloneNode(true), label);
}
const statusChip = (status) => node("span", "status " + status, status);
// Worker spans count UTF-8 bytes. The editor counts UTF-16 code units.
const encoder = new TextEncoder(),
  decoder = new TextDecoder();
const utf16 = (value, bytes) =>
  decoder.decode(encoder.encode(value).subarray(0, bytes)).length;
function editorRange(value, { span, range }) {
  if (span)
    return {
      from: utf16(value, span.start),
      to: utf16(value, span.start + span.length),
    };
  if (!range) return;
  const lines = value.split("\n");
  const at = ({ line, column }) =>
    lines.slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0) +
    utf16(lines[line - 1] ?? "", column - 1);
  return { from: at(range.start), to: at(range.end) };
}
function lineOf(value, offset) {
  return value.slice(0, offset).split("\n").length;
}

function fileOptions() {
  const paths = [...new Set([...Object.keys(saved), ...edits.keys()])]
    .filter((p) => p.endsWith(".sql") && exists(p))
    .sort();
  const group = (label, list) => {
    const g = document.createElement("optgroup");
    g.label = label;
    for (const p of list)
      g.append(
        new Option(
          p + (edits.has(p) || edits.has(callerOf(p)) ? " · edited" : ""),
          p,
        ),
      );
    return g;
  };
  $("file").replaceChildren(
    group(
      "Schema",
      paths.filter((p) => p.startsWith("schema/")),
    ),
    group(
      "Saved SQL",
      paths.filter((p) => !p.startsWith("schema/")),
    ),
  );
  $("file").value = openPath;
  $("revertAll").disabled = !edits.size && !Object.keys(choice).length;
}
function setText(path, value) {
  if (value === saved[path]) edits.delete(path);
  else edits.set(path, value);
  if (path.startsWith("schema/")) choice = {};
  guideStep = undefined;
  markGuide();
  fileOptions();
  schedule();
}
function openFile(path, focus) {
  openPath = path;
  fileOptions();
  fileView?.destroy();
  fileView = window.createSqlEditor(
    $("fileEditor"),
    text(path),
    () => setText(path, fileView.state.doc.toString()),
    "Edit " + path,
  );
  callerView?.destroy();
  callerView = undefined;
  const caller = callerOf(path);
  $("caller").hidden = path.startsWith("schema/") || !exists(caller);
  if (!$("caller").hidden) {
    $("callerName").textContent = caller;
    callerView = window.createSqlEditor(
      $("callerEditor"),
      text(caller),
      () => setText(caller, callerView.state.doc.toString()),
      "Edit " + caller,
      { plain: true },
    );
  }
  $("runResult").hidden = true;
  renderFile();
  if (focus) {
    $("fileEditor").scrollIntoView({ block: "nearest" });
    fileView.focus();
  }
}
$("file").onchange = () => openFile($("file").value);

function schedule(delay = 300) {
  clearTimeout(previewTimer);
  // Invalidate any request in flight. Its answer describes older text.
  previewSeq++;
  phase = "loading";
  renderState();
  previewTimer = setTimeout(refresh, delay);
}
async function refresh() {
  clearTimeout(previewTimer);
  const id = ++previewSeq;
  const request = { action: "impact", files: Object.fromEntries(edits) };
  if (choice.rename) request.rename = choice.rename;
  if (choice.noRename) request.noRename = true;
  phase = "loading";
  renderState();
  const response = await send(request);
  if (id !== previewSeq) return;
  show(response, request);
}
function show(response, request) {
  result = response;
  resultRequest = request;
  phase = response?.impact ? "current" : "error";
  render();
}
function renderState() {
  const loading = phase === "loading";
  $("preview").ariaBusy = String(loading);
  $("preview").classList.toggle("stale", loading && !!result);
  $("previewState").textContent = loading
    ? "Checking…"
    : phase === "error"
      ? "Analysis failed"
      : "Current";
  for (const id of ["impactPanel", "planBody", "report"]) $(id).inert = loading;
  if (loading) {
    $("summary").replaceChildren(
      node("span", "outdated", "Outdated · checking your edit…"),
    );
    renderFileDiagnostics();
  }
  renderApply();
  renderRunBar();
}
function render() {
  renderState();
  $("engine").textContent = result?.engine ?? "…";
  renderSummary();
  renderImpact();
  renderPlan();
  $("report").textContent =
    result?.text ?? "No report. The request failed: " + result?.error;
  renderFile();
}
function renderSummary() {
  if (phase === "error") {
    const first = result.diagnostics?.[0];
    $("summary").replaceChildren(
      statusChip("error"),
      " ",
      first
        ? (first.file ? first.file + ": " : "") +
            first.code +
            " " +
            first.message.split("\n")[0]
        : result.error,
    );
    return;
  }
  const s = result.impact.summary;
  const parts = [
    [s.changed, "changed"],
    [s.broken, "broken"],
    [s.fixed, "fixed"],
    ...(s.indeterminate ? [[s.indeterminate, "indeterminate"]] : []),
    [s.views, s.views === 1 ? "affected view" : "affected views"],
  ];
  $("summary").replaceChildren(
    ...parts.flatMap(([n, label], i) => [
      i ? " · " : "",
      node(
        "span",
        "count" + (n ? " some" : ""),
        node("b", "", String(n)),
        " " + label,
      ),
    ]),
  );
}
function section(title, ...children) {
  return node("section", "", node("h4", "", title), ...children);
}
function errorBox(title) {
  const box = node("div", "callout error", node("h4", "", title));
  for (const d of result.diagnostics ?? []) {
    const head = node("p", "", d.file ? code(d.file) : "", " ", d.code ?? "");
    if (d.file && d.file !== openPath && exists(d.file)) {
      const open = node("button", "link", "Open " + d.file);
      open.onclick = () => openFile(d.file, true);
      head.append(" ", open);
    }
    box.append(head, node("pre", "", d.message));
  }
  if (!result.diagnostics?.length) box.append(node("pre", "", result.error));
  if (result.detail)
    box.append(node("p", "detail", "Engine message: " + result.detail));
  return box;
}
function fieldList(side, key, other) {
  const list = side[key] ?? [];
  const peer = new Map((other?.[key] ?? []).map((f) => [f.name, f]));
  if (!list.length) return node("p", "none", "None");
  return node(
    "ul",
    "fields",
    ...list.map((f) => {
      const was = peer.get(f.name);
      const differs =
        other && !other.error && (!was || was.sql !== f.sql || was.ts !== f.ts);
      return node(
        "li",
        differs ? "differs" : "",
        node("span", "name", f.name),
        node("span", "sql", f.sql),
        " ",
        node("span", "ts", f.ts),
      );
    }),
  );
}
function contractSide(label, side, other) {
  const box = node("div", "half", node("h5", "", label));
  if (!side) box.append(node("p", "none", "Not analysed"));
  else if (side.error)
    box.append(node("p", "error", side.error.code + " " + side.error.message));
  else {
    box.append(
      node("h6", "", "Params"),
      fieldList(side, "params", other),
      node("h6", "", "Row"),
      fieldList(side, "row", other),
    );
    if (side.dynamic) box.append(node("p", "none", "Dynamic SQL"));
  }
  return box;
}
function callerLine(file) {
  const caller = callerOf(file);
  if (!exists(caller)) return;
  const entry = result.callers?.[caller];
  const line = node(
    "p",
    "callerLine",
    node("b", "", "TS"),
    " ",
    code(caller),
    " ",
  );
  if (!entry) line.append(node("span", "muted", "Not checked"));
  else if (entry.skipped)
    line.append(
      node("span", "status invalid", "not checked"),
      " " + entry.skipped,
    );
  else if (entry.diagnostics.length)
    line.append(
      node(
        "span",
        "status broken",
        entry.diagnostics.length === 1
          ? "1 TypeScript error"
          : entry.diagnostics.length + " TypeScript errors",
      ),
      " " + entry.diagnostics[0].text,
    );
  else line.append(node("span", "status fixed", "type-checks"));
  return line;
}
function fileRow(c) {
  const id = "contract-" + c.file.replace(/\W/g, "-");
  const button = node(
    "button",
    "fileRow",
    kindLabel(c),
    node("code", "path", c.file),
    statusChip(c.status),
  );
  button.setAttribute("aria-expanded", String(expanded.has(c.file)));
  button.setAttribute("aria-controls", id);
  const open = node("button", "", "Open " + c.file.split("/").pop());
  open.onclick = () => openFile(c.file, true);
  const detail = node(
    "div",
    "detail",
    node(
      "div",
      "compare",
      contractSide("Before · history", c.before, c.after),
      contractSide("After · your edit", c.after, c.before),
    ),
    callerLine(c.file),
    open,
  );
  detail.id = id;
  detail.hidden = !expanded.has(c.file);
  button.onclick = () => {
    const on = !expanded.has(c.file);
    if (on) expanded.add(c.file);
    else expanded.delete(c.file);
    button.setAttribute("aria-expanded", String(on));
    detail.hidden = !on;
  };
  return node("li", "", button, detail);
}
function renderImpact() {
  const panel = $("impactPanel");
  if (phase === "error") {
    panel.replaceChildren(
      errorBox(
        result.diagnostics?.length
          ? "The edited schema was rejected"
          : "The analysis failed",
      ),
      node("p", "muted", "No impact is shown until the analysis succeeds."),
    );
    return;
  }
  const { objects, columnsOnly, contracts, views, limitations } = result.impact;
  const parts = [];
  parts.push(
    section(
      "Schema changes",
      objects.length
        ? node(
            "ul",
            "objects",
            ...objects.map((o) =>
              node(
                "li",
                "",
                node("p", "", code(o.name), " ", statusChip(o.status)),
                ...o.columns.map((col) =>
                  node(
                    "p",
                    "delta",
                    code(col.column),
                    " ",
                    node("span", "sql", col.before ?? "absent"),
                    " → ",
                    node("span", "sql", col.after ?? "absent"),
                    col.before === col.after
                      ? " (position " + col.from + " → " + col.to + ")"
                      : "",
                  ),
                ),
              ),
            ),
          )
        : node("p", "none", "No table or view differs from history."),
      ...columnsOnly.map((name) =>
        node("p", "muted", name + ": compared by columns only."),
      ),
    ),
  );
  const order = ["broken", "invalid", "changed", "fixed", "indeterminate"];
  const affected = contracts
    .filter((c) => c.status !== "unchanged")
    .sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));
  const unchanged = contracts.filter((c) => c.status === "unchanged");
  const list = node("ul", "files", ...affected.map(fileRow));
  const toggle = node(
    "button",
    "more",
    (showUnchanged ? "Hide " : "Show ") +
      unchanged.length +
      " unchanged " +
      (unchanged.length === 1 ? "file" : "files"),
  );
  toggle.setAttribute("aria-expanded", String(showUnchanged));
  toggle.onclick = () => {
    showUnchanged = !showUnchanged;
    renderImpact();
    $("impactPanel").querySelector(".more")?.focus();
  };
  const rest = node("ul", "files", ...unchanged.map(fileRow));
  rest.hidden = !showUnchanged;
  parts.push(
    section(
      "Saved files · " + contracts.length,
      affected.length ? list : node("p", "none", "No saved file is affected."),
      unchanged.length ? toggle : undefined,
      rest,
    ),
  );
  if (views.length)
    parts.push(
      section(
        "Materialised views",
        node(
          "ul",
          "views",
          ...views.map((v) => {
            const after = v.after ?? v.before;
            const review = v.after?.review ?? [];
            return node(
              "li",
              "",
              node(
                "p",
                "",
                code(v.name),
                " ",
                node(
                  "span",
                  "muted",
                  (after?.source ?? "?") + " → " + (after?.destination ?? "?"),
                ),
              ),
              review.length
                ? node(
                    "ul",
                    "review",
                    ...review.map((r) =>
                      node("li", "", node("b", "", "Review "), r),
                    ),
                  )
                : node("p", "none", "No review notes."),
            );
          }),
        ),
      ),
    );
  if (limitations.length)
    parts.push(
      section(
        "Limitations",
        node("ul", "review", ...limitations.map((l) => node("li", "", l))),
      ),
    );
  panel.replaceChildren(...parts);
}
const flags = (change) => [
  ...(change.dataImpact === "rewrite" ? ["--allow-rewrite"] : []),
  ...(change.dataImpact === "destructive" ? ["--allow-destructive"] : []),
  ...(change.approval ? ["--confirm <token>"] : []),
];
function renderPlan() {
  const body = $("planBody");
  if (phase === "error") {
    body.replaceChildren(
      node(
        "div",
        "callout error",
        node("h4", "", "No migration"),
        node(
          "p",
          "",
          result.diagnostics?.length
            ? "The edited schema was rejected. See Impact for the message."
            : "The analysis failed: " + result.error,
        ),
      ),
    );
    return;
  }
  const plan = result.plan;
  const parts = [];
  if (choice.rename || choice.noRename) {
    const undo = node("button", "link", "Choose again");
    undo.onclick = () => {
      choice = {};
      fileOptions();
      schedule(0);
    };
    parts.push(
      node(
        "p",
        "choice",
        "Previewing with ",
        code(
          choice.noRename
            ? "--no-rename"
            : "--rename " + choice.rename.join(" --rename "),
        ),
        ". ",
        undo,
      ),
    );
  }
  if (plan.error) {
    parts.push(
      node(
        "div",
        "callout refused",
        node("h4", "", "The planner refused this schema"),
        node("pre", "", plan.error),
        plan.code
          ? node(
              "p",
              "muted",
              "Code ",
              code(plan.code),
              plan.target ? " · target " : "",
              plan.target ? code(plan.target) : "",
            )
          : undefined,
      ),
    );
    for (const r of plan.renames ?? []) {
      const options = node("div", "options");
      for (const to of r.candidates) {
        const b = node("button", "", "Rename to " + to);
        b.onclick = () => {
          choice = { rename: [r.column + "=" + to] };
          fileOptions();
          schedule(0);
        };
        options.append(b);
      }
      const drop = node("button", "", "Drop and add");
      drop.onclick = () => {
        choice = { noRename: true };
        fileOptions();
        schedule(0);
      };
      options.append(drop);
      parts.push(
        node(
          "fieldset",
          "renames",
          node("legend", "", "What happened to ", code(r.column), "?"),
          options,
        ),
      );
    }
    body.replaceChildren(...parts);
    return;
  }
  if (!plan.sql.length) {
    parts.push(
      node(
        "p",
        "none",
        "No schema changes. History already matches the edited schema.",
      ),
    );
    body.replaceChildren(...parts);
    return;
  }
  parts.push(node("pre", "sql", plan.sql.join("\n")));
  if (plan.risks.length)
    parts.push(
      node(
        "ul",
        "risks",
        ...plan.risks.map((r) => node("li", "", node("b", "", "Warning "), r)),
      ),
    );
  parts.push(
    node(
      "ol",
      "changes",
      ...plan.changes.map((c) => {
        const runs = c.sandbox.class === "Executable";
        const need = flags(c);
        return node(
          "li",
          "",
          node("code", "statement", c.sql.trim()),
          node(
            "dl",
            "",
            node("dt", "", "Compatibility"),
            node("dd", "", c.compatibility),
            node("dt", "", "Data impact"),
            node("dd", "", c.dataImpact),
            node("dt", "", "CLI approval"),
            node(
              "dd",
              "",
              ...(need.length
                ? need.flatMap((f, i) => [i ? " " : "", code(f)])
                : ["None"]),
            ),
            node("dt", "", "Sandbox"),
            node(
              "dd",
              "",
              node(
                "span",
                "status " + (runs ? "runs" : "preview"),
                runs ? "Runs in sandbox" : "Preview only",
              ),
              " ",
              node("span", "muted", c.sandbox.reason),
            ),
          ),
        );
      }),
    ),
  );
  body.replaceChildren(...parts);
}
function applyBlocker() {
  if (phase === "loading") return "Wait for the analysis of your edit.";
  if (phase === "error") return "Unavailable: the analysis failed.";
  const plan = result.plan;
  if (plan.error) return "Unavailable: the planner refused this schema.";
  if (!plan.sql.length) return "No schema changes to apply.";
  if (!plan.executable) {
    const n = plan.changes.filter(
      (c) => c.sandbox.class !== "Executable",
    ).length;
    return (
      "Unavailable: " +
      (n === 1 ? "1 statement is" : n + " statements are") +
      " preview only in this browser sandbox."
    );
  }
}
function renderApply() {
  const blocker = result ? applyBlocker() : "Wait for the analysis.";
  $("apply").disabled = !!blocker;
  $("applyNote").textContent =
    blocker ??
    "Runs " +
      (result.plan.sql.length === 1 ? "this statement" : "these statements") +
      " against the sandbox rows.";
}
$("apply").onclick = async () => {
  if (applyBlocker()) return;
  const request = { ...resultRequest, action: "apply", sql: result.plan.sql };
  const id = ++previewSeq;
  phase = "loading";
  $("migration").inert = true;
  renderState();
  const response = await send(request);
  $("migration").inert = false;
  if (id !== previewSeq) return;
  if (response.error) {
    show(response, request);
    $("applyNote").textContent = "Apply failed. " + response.error;
    return;
  }
  const { applied, tables: next, ...rest } = response;
  for (const [path, value] of edits) saved[path] = value;
  edits.clear();
  choice = {};
  tables = next;
  select(queryTable);
  history.push(...applied);
  $("log").textContent = history
    .map((s, i) => "✓  " + String(i + 1).padStart(3, "0") + "   " + s)
    .reverse()
    .join("\n");
  const target = /^ALTER TABLE (\w+) (?:ADD|MODIFY) COLUMN (\w+)/.exec(
    applied[0] ?? "",
  );
  const name = target?.[1] ?? /^CREATE TABLE (\w+)/.exec(applied[0] ?? "")?.[1];
  if (name && tables.has(name)) {
    const t = tables.get(name);
    $("changedTitle").textContent = name + " in the sandbox";
    $("changed").hidden = false;
    grid(
      "changedRows",
      t.data,
      t.columns.map((c) => c[0]),
      new Map(t.columns),
      target?.[2],
    );
  }
  show(rest, { action: "impact", files: {} });
  fileOptions();
  openFile(openPath);
  $("applyNote").textContent =
    "Applied " +
    applied.length +
    (applied.length === 1 ? " statement" : " statements") +
    " to the sandbox.";
  if (guideStep === "review" || guideStep === "applied") {
    guideStep = "applied";
    markGuide();
  }
};
function renderFileDiagnostics() {
  const current = phase !== "loading" && result;
  const list = $("fileDiagnostics");
  const value = text(openPath) ?? "";
  const own = current
    ? (result.diagnostics ?? []).filter((d) => d.file === openPath)
    : [];
  list.replaceChildren(
    ...own.map((d) => {
      const at = editorRange(value, d);
      return node(
        "li",
        "",
        node("b", "", d.code),
        at ? " line " + lineOf(value, at.from) + " · " : " ",
        d.message,
      );
    }),
  );
  list.hidden = !own.length;
  if (fileView)
    window.setEditorDiagnostics(
      fileView,
      own.flatMap((d) => {
        const at = editorRange(value, d);
        return at ? [{ ...at, message: d.code + " " + d.message }] : [];
      }),
    );
  if (!callerView) return;
  const caller = callerOf(openPath);
  const entry = current ? result.callers?.[caller] : undefined;
  const callerList = $("callerDiagnostics");
  const items = [];
  let state;
  if (phase === "loading") state = "Checking…";
  else if (!entry) {
    state = "Not checked";
    items.push(node("li", "", "Not checked: the analysis did not finish."));
  } else if (entry.skipped) {
    state = "Not checked";
    items.push(node("li", "", "Not checked: " + entry.skipped));
  } else {
    const source = text(caller);
    state = entry.diagnostics.length
      ? entry.diagnostics.length +
        (entry.diagnostics.length === 1
          ? " TypeScript error"
          : " TypeScript errors")
      : "Type-checks";
    for (const d of entry.diagnostics)
      items.push(
        node(
          "li",
          "",
          node("b", "", "TS" + d.code),
          " line " + lineOf(source, d.start) + " · " + d.text,
        ),
      );
    window.setEditorDiagnostics(
      callerView,
      entry.diagnostics.map((d) => ({
        from: d.start,
        to: d.start + d.length,
        message: d.text,
      })),
    );
  }
  $("callerState").textContent = state;
  $("callerState").className =
    entry && !entry.skipped && !entry.diagnostics.length ? "ok" : "";
  callerList.replaceChildren(...items);
  callerList.hidden = !items.length;
}
const contractOf = (path) =>
  result?.impact?.contracts.find((c) => c.file === path);
function renderRunBar() {
  const contract = contractOf(openPath);
  const query = contract?.after?.kind === "query";
  $("runBar").hidden = !query;
  if (!query) return;
  const names = contract.after.params.map((p) => p.name);
  const inputs = $("runParams");
  if (
    inputs.dataset.file !== openPath ||
    inputs.dataset.names !== names.join()
  ) {
    inputs.dataset.file = openPath;
    inputs.dataset.names = names.join();
    inputs.replaceChildren(
      ...contract.after.params.map((p) => {
        const label = node("label", "", p.name + " · " + p.sql);
        const input = node("input", "");
        input.name = p.name;
        input.value = defaults[p.name] ?? "";
        label.append(input);
        return label;
      }),
    );
  }
  // The sandbox holds history. Run only when the edit matches it.
  const blocker =
    phase !== "current"
      ? "Wait for the analysis."
      : result.plan.error || result.plan.sql.length
        ? "Apply the migration first. The sandbox still has the history schema."
        : contract.status === "broken" || contract.status === "invalid"
          ? "Fix the SQL first."
          : undefined;
  $("runFile").disabled = !!blocker;
  $("runNote").textContent =
    blocker ?? "Runs your saved SQL against the sandbox rows.";
}
async function runOpenFile() {
  const contract = contractOf(openPath);
  if ($("runFile").disabled || !contract) return;
  const bindings = Object.fromEntries(
    [...$("runParams").querySelectorAll("input")].map((i) => [i.name, i.value]),
  );
  $("runFile").disabled = true;
  $("runResult").hidden = false;
  $("runTitle").textContent = openPath.split("/").pop();
  $("runCount").textContent = "Running…";
  $("runRows").replaceChildren();
  const r = await send({ action: "run", sql: text(openPath), bindings });
  renderRunBar();
  if (r.error) {
    $("runCount").textContent = "Failed";
    $("runRows").replaceChildren(node("pre", "error", r.error));
    return;
  }
  $("runCount").textContent =
    r.data.length + (r.data.length === 1 ? " row" : " rows");
  const row = contract.after.row;
  grid(
    "runRows",
    r.data,
    row.map((f) => f.name),
    new Map(row.map((f) => [f.name, f.ts])),
  );
}
$("runFile").onclick = runOpenFile;
function renderFile() {
  renderFileDiagnostics();
  renderRunBar();
}
// Tabs follow the ARIA tabs pattern.
const tabs = [...document.querySelectorAll('#preview [role="tab"]')];
function selectTab(tab, focus) {
  for (const t of tabs) {
    const on = t === tab;
    t.setAttribute("aria-selected", String(on));
    t.tabIndex = on ? 0 : -1;
    $(t.getAttribute("aria-controls")).hidden = !on;
  }
  if (focus) tab.focus();
}
for (const [i, tab] of tabs.entries()) {
  tab.onclick = () => selectTab(tab);
  tab.onkeydown = (e) => {
    const next = {
      ArrowRight: tabs[(i + 1) % tabs.length],
      ArrowLeft: tabs[(i + tabs.length - 1) % tabs.length],
      Home: tabs[0],
      End: tabs.at(-1),
    }[e.key];
    if (!next) return;
    e.preventDefault();
    selectTab(next, true);
  };
}
// The guided example edits text through the shared scenarios.
const steps = [...document.querySelectorAll("#guide [data-step]")];
function markGuide() {
  const index = steps.findIndex(
    (b) => b.dataset.step === (guideStep === "applied" ? "review" : guideStep),
  );
  steps.forEach((b, i) => b.setAttribute("aria-pressed", String(i === index)));
  $("runSlow").hidden =
    guideStep !== "applied" || !exists("queries/observability/slow-traces.sql");
  $("guideNote").textContent =
    guideStep === undefined
      ? "Each step edits the files below. The results come from the analysis."
      : guideStep === "applied"
        ? "Applied. Run slow-traces to read the widened column from the sandbox."
        : guideStep === "review"
          ? "Step 4 of 4. Review the statement and its warnings, then apply."
          : "Step " + (index + 1) + " of 4 is in the editor. Read the impact.";
}
const opens = {
  "widen-duration": "schema/spans.sql",
  "repair-binding": "commands/record-span.sql",
  "repair-callers": "commands/record-span.sql",
};
function useScenario(id) {
  let next;
  try {
    next = applyScenario(saved, id);
  } catch {
    $("guideNote").textContent =
      "This change no longer applies to the saved files. Reset to start again.";
    return false;
  }
  edits.clear();
  for (const [path, value] of Object.entries(next))
    if (value !== saved[path]) edits.set(path, value);
  choice = {};
  const first = [...edits.keys()].find((p) => p.endsWith(".sql")) ?? openPath;
  openFile(opens[id] ?? first);
  schedule(0);
  return true;
}
for (const b of steps)
  b.onclick = () => {
    const id = b.dataset.step;
    if (id === "review") {
      guideStep = "review";
      markGuide();
      selectTab(tabs[1]);
      $("preview").scrollIntoView({ block: "nearest" });
      return;
    }
    if (!useScenario(id)) return;
    guideStep = id;
    markGuide();
    selectTab(tabs[0]);
  };
$("runSlow").onclick = () => {
  openFile("queries/observability/slow-traces.sql");
  runOpenFile();
  $("runResult").scrollIntoView({ block: "nearest" });
};
$("scenario").onchange = () => {
  const id = $("scenario").value;
  if (!id) return;
  guideStep = undefined;
  markGuide();
  useScenario(id);
  $("scenario").value = "";
};
$("revertAll").onclick = () => {
  edits.clear();
  choice = {};
  guideStep = undefined;
  markGuide();
  openFile(openPath);
  schedule(0);
};
function startImpact(sample) {
  saved = { ...sample.sample };
  const guided = new Set(steps.map((b) => b.dataset.step));
  for (const s of sample.scenarios)
    if (!guided.has(s.id)) $("scenario").append(new Option(s.title, s.id));
  openFile(openPath);
  show(sample.impact, { action: "impact", files: {} });
}
const batchEditor = window.createSqlEditor(
  $("batchEditor"),
  "INSERT INTO event_history\nSELECT id, workspace_id\nFROM events\nWHERE id >= {from:UInt64}\n  AND id < {to:UInt64}",
  () => {},
  "Edit backfill SQL",
);
let completed = 0;
function line(text, style) {
  const output = el("span", "");
  for (const part of text.split(/(--[a-z-]+(?: 1)?)/g)) {
    if (part.startsWith("--")) output.append(el("code", part));
    else output.append(part);
  }
  output.append("\n");
  output.className = style;
  $("terminal").append(output);
}
const delay = () =>
  matchMedia("(prefers-reduced-motion: reduce)").matches
    ? Promise.resolve()
    : new Promise((resolve) => setTimeout(resolve, 650));
$("batch").onclick = async () => {
  $("batch").disabled = true;
  $("batchEditor").inert = true;
  $("batchLabel").textContent = "Running…";
  $("progress").textContent = completed
    ? "Copying IDs 4–6…"
    : "Copying IDs 1–3…";
  if (!completed) $("terminal").replaceChildren();
  const command = completed
    ? "resume event_history --ingestion-paused"
    : "run event_history --ingestion-paused --batches 1";
  line("$ npx clickbox backfill " + command, "kw");
  $("terminal").classList.add("busy");
  await delay();
  const result = await send({
    action: "batch",
    sql: batchEditor.state.doc.toString(),
  });
  $("terminal").classList.remove("busy");
  if (result.error) {
    line(result.error, "error");
    $("progress").textContent = completed + " of 2 batches";
    $("batch").disabled = false;
    $("batchEditor").inert = !!completed;
    $("batchLabel").textContent = completed
      ? "Resume backfill"
      : "Run backfill";
    return;
  }
  tables = result.tables;
  completed = result.checkpoint;
  $("meter").value = completed;
  const table = tables.get("event_history");
  select(table.name);
  grid(
    "copied",
    table.data,
    table.columns.map((c) => c[0]),
  );

  $("progress").textContent =
    completed + " of 2 batches · " + table.total + " rows";
  const state = result.failed
    ? "verification failed"
    : completed === 2
      ? "verified"
      : "paused";
  line(
    "event_history · " + state + " · " + completed + "/2 batches\n",
    result.failed ? "error" : "ty",
  );
  $("batch").disabled = completed === 2;
  $("batchLabel").textContent =
    completed === 1
      ? "Resume backfill"
      : result.failed
        ? "Verification failed"
        : "Verified";
  $("range").textContent =
    completed === 1
      ? "Next batch · Event IDs 4–6"
      : result.failed
        ? "Rows differ from the source"
        : "All rows match the source";
  $("batchHint").textContent = "Read only";
};
$("retry").onclick = () => location.reload();
async function start() {
  // Only the first render uses the pristine sample. All user actions go to
  // the fresh worker, which queues requests while it opens the database.
  const sample = JSON.parse(INITIAL_SAMPLE, (_, value) =>
    value?.$map ? new Map(value.$map) : value,
  );
  window.engineStatus("Starting…");
  const live = send({ action: "state" });
  tables = sample.tables;
  select(queryTable);
  $("batch").disabled = false;
  startImpact(sample);
  await check(true, sample);
  syncChapter();
  window.addEventListener("popstate", syncChapter);
  $("workspace").inert = false;
  $("loading").hidden = true;
  $("workspace").setAttribute("aria-busy", "false");
  editor.requestMeasure();
  const state = await live;
  if (state.error) throw Error(state.error);
  window.engineStatus("Ready");
}
start().catch(() => {
  $("loadingText").textContent = "Couldn’t start the sample database.";
  $("loading").hidden = false;
  $("workspace").inert = true;
  $("status").textContent = "Unavailable";
  $("loading").classList.add("failed");
  $("retry").hidden = false;
  $("workspace").setAttribute("aria-busy", "false");
});
