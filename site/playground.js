import { initialBindings, previewCode, previewTypes } from "./preview-code.js";
const $ = (id) => document.getElementById(id);
const examples = window.examples;
const defaults = { ...initialBindings, id: "8", name: "delivered" };
const el = (tag, text) => {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
};
let tables = new Map(),
  selected = "events",
  revision = 0,
  planId = 0,
  debounce,
  history = [];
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
  for (const id of ["tables", "target"]) {
    $(id).replaceChildren(...[...tables.keys()].map((k) => new Option(k, k)));
    $(id).value = id === "tables" ? queryTable : name;
  }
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
  if (!$("migration").hidden) openSchema();
}
$("target").onchange = () => select($("target").value);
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
    queryTable = index === 3 ? "boundaries" : "events";
    originalQuery = examples[index];
    replace(editor, drafts.get(index) ?? originalQuery);
    clearTimeout(debounce);
    $("tip").textContent = [
      "Rename label in the SQL and watch the row type change.",
      "Change workspaceId to count events for another workspace.",
      "Join events with boundaries and inspect the inferred row.",
      "Try 9007199254740993 to see how bigint preserves the ID.",
      "Set the values, insert a row, then check Source rows.",
      "Use this after renaming name to display_name.",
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
  if (!$("migration").hidden) openSchema();
  if (!$("backfill").hidden) batchEditor.requestMeasure();
  if (!$("query").hidden) {
    if (selected !== queryTable) select(queryTable);
    editor.requestMeasure();
  }
}
function syncChapter() {
  const url = new URL(location.href);
  const demo = url.searchParams.get("demo");
  const chapter = chapters.find((button) => button.dataset.demo === demo);
  if (!chapter && demo !== null) {
    url.searchParams.set("demo", chapters[0].dataset.demo);
    window.history.replaceState(null, "", url);
  }
  showChapter(chapter ?? chapters[0]);
}
for (const button of chapters) {
  button.onclick = () => {
    const url = new URL(location.href);
    if (url.searchParams.get("demo") === button.dataset.demo) return;
    url.searchParams.set("demo", button.dataset.demo);
    window.history.pushState(null, "", url);
    showChapter(button);
  };
}
function replace(view, insert) {
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert } });
}
const schemas = new Map();
let schemaEditor, preview;
function clearPlan() {
  planId++;
  preview = undefined;
  $("apply").hidden = true;
  $("check").textContent = "";
  paint("plan", "Your ALTER TABLE statement will appear here.");
}
function openSchema() {
  clearPlan();
  const t = tables.get(selected);
  const original =
    "CREATE TABLE " +
    selected +
    " (\n  " +
    t.columns.map((c) => c.join(" ")).join(",\n  ") +
    "\n);";
  $("changed").hidden = true;
  $("filename").textContent = "schema/" + selected + ".sql";
  schemaEditor?.destroy();
  schemaEditor = window.createSqlEditor(
    $("schema"),
    schemas.get(selected) ?? original,
    () => {
      schemas.set(selected, schemaEditor.state.doc.toString());
      clearPlan();
      updateActions();
    },
    "Edit table definition",
  );
  function updateActions() {
    const unchanged = schemaEditor.state.doc.toString() === original;
    $("generate").disabled = unchanged;
    $("suggest").disabled = !unchanged;
  }
  updateActions();
  const name = ["country", "region", "city", "source"].find(
    (k) => !t.columns.some(([key]) => key === k),
  );
  $("suggest").hidden = !name;
  $("suggest").textContent = "Try adding " + name;
  $("suggest").onclick = () => {
    const doc = schemaEditor.state.doc.toString();
    const to = doc.lastIndexOf(")");
    if (to < 0)
      return error("plan", "Close the column list with a parenthesis first.");
    const from = doc.slice(0, to).trimEnd().length;
    const insert = ",\n  " + name + " String";
    schemaEditor.dispatch({
      changes: { from, insert },
      selection: { anchor: from + 4, head: from + 4 + name.length },
    });
    schemaEditor.focus();
  };
}
$("generate").onclick = async () => {
  clearPlan();
  const id = planId;
  const input = {
    action: "migrate",
    table: selected,
    sql: schemaEditor.state.doc.toString(),
  };
  const result = await send(input);
  if (id !== planId) return;
  if (result.error) return error("plan", result.error);
  preview = { ...input, preview: result.sql };
  paint("plan", result.sql);
  $("apply").hidden = false;
  $("generate").disabled = true;
};
$("apply").onclick = async () => {
  if (!preview) return;
  const input = preview;
  $("migration").inert = true;
  $("tables").inert = true;
  const result = await send(input);
  $("migration").inert = false;
  $("tables").inert = false;
  if (result.error) {
    clearPlan();
    $("generate").disabled = false;
    error("plan", result.error);
    return;
  }
  tables = result.tables;
  schemas.delete(input.table);
  history.push(result.sql);
  $("log").textContent = history
    .map((s, i) => "✓  " + String(i + 1).padStart(3, "0") + "   " + s)
    .reverse()
    .join("\n");
  select(input.table);
  const t = tables.get(input.table);
  $("changedTitle").textContent = input.table + " after migration";
  $("changed").hidden = false;
  grid(
    "changedRows",
    t.data,
    t.columns.map((c) => c[0]),
    new Map(t.columns),
    result.sql.match(/(?:ADD COLUMN|TO) (\w+)/)?.[1],
  );
  $("results").replaceChildren();
  $("count").textContent = "";
  const diagnostic = await send({ sql: sql() });
  $("check").textContent = diagnostic.error
    ? "Migration applied. Your query failed. Open Query to see why."
    : "Migration applied. Your query still passes.";
  check(true);
};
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
