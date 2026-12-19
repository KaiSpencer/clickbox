const $ = (id) => document.getElementById(id);
const examples = window.examples;
const defaults = { workspaceId: "7", id: "8", name: "delivered" };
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
  ready = false,
  history = [];
const drafts = new Map([["events", examples[0]]]);
let queryTable = "events";
const editor = window.createSqlEditor($("editor"), examples[0], () => {
  drafts.set(queryTable, sql());
  $("examples").selectedIndex =
    examples.indexOf(sql()) < 0 ? examples.length : examples.indexOf(sql());
  clearTimeout(debounce);
  revision++;
  $("run").disabled = true;
  $("results").replaceChildren();
  $("count").textContent = "";
  $("types").textContent = "Checking…";
  debounce = setTimeout(() => check(), 240);
});
const sql = () => editor.state.doc.toString();
const values = () =>
  Object.fromEntries(
    [...$("params").querySelectorAll("input")].map((i) => [i.name, i.value]),
  );
window.engineStatus = (status) => {
  $("status").textContent = status;
  $("status").classList.toggle("ok", status === "Ready");
};
$("reset").onclick = () => location.reload();
function paint(target, text) {
  const node = $(target);
  node.classList.remove("error");
  node.replaceChildren();
  for (const token of text.split(
    /(\b(?:type|ALTER|TABLE|ADD|COLUMN|RENAME|TO|INSERT|INTO|SELECT|FROM|WHERE|AND|bigint|string|number|boolean|UInt64|String|Bool|Date|readonly)\b)/g,
  )) {
    const span = el("span", token);
    if (/^(?:type|[A-Z]+)$/.test(token)) span.className = "kw";
    else if (/^(?:[a-z]+|UInt64|String|Bool|Date)$/.test(token))
      span.className = "ty";
    node.append(span);
  }
}
function error(target, message) {
  $(target).textContent = message;
  $(target).classList.add("error");
}
function grid(id, data, keys) {
  const table = el("table", "");
  const head = table.createTHead().insertRow();
  for (const key of keys) head.append(el("th", key));
  for (const row of data) {
    const tr = table.insertRow();
    for (const key of keys) tr.insertCell().textContent = row[key] ?? "NULL";
  }
  $(id).replaceChildren(table);
}
function select(name) {
  selected = name;
  $("tables").replaceChildren();
  for (const t of tables.values()) {
    const b = el("button", t.name);
    b.prepend($("tableIcon").content.cloneNode(true));
    b.append(el("small", t.total + (t.total === 1 ? " row" : " rows")));
    b.setAttribute("aria-pressed", t.name === name);
    b.onclick = () => {
      select(t.name);
      if (!$("query").hidden) {
        queryTable = t.name;
        const query = drafts.get(t.name) ?? "SELECT *\nFROM " + t.name;
        replace(editor, query);
        clearTimeout(debounce);
        $("params").replaceChildren();
        check(true);
      }
    };
    $("tables").append(b);
    if (t.name !== name) continue;
    for (const [key, type] of t.columns) {
      const line = el("div", key);
      line.className = "field";
      line.append(el("span", type));
      $("tables").append(line);
    }
    $("caption").textContent =
      name + (t.total > 50 ? " · First 50 rows" : " · Preview");
    grid(
      "contents",
      t.data,
      t.columns.map((c) => c[0]),
    );
  }
  if (!$("migration").hidden) openSchema();
}
async function send(payload) {
  try {
    return await window.demoRequest(payload);
  } catch (e) {
    return { error: e.message };
  }
}
async function check(auto = false) {
  if (!ready) return;
  const id = ++revision;
  $("run").disabled = true;
  const info = await send({ sql: sql() });
  if (id !== revision) return;
  const previous = values();
  if (info.error) {
    error("types", info.error);
    $("count").textContent = "Check failed";
    $("params").replaceChildren();
    return;
  }
  const signature = (name, fields) =>
    "type " +
    name +
    " = {\n" +
    fields
      .replace(/; /g, ";\n")
      .split("\n")
      .map((line) => "  " + line)
      .join("\n") +
    "\n}";
  paint(
    "types",
    [
      info.params && signature("Params", info.params),
      info.row && signature("Row", info.row),
    ]
      .filter(Boolean)
      .join("\n\n"),
  );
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
      $("results").replaceChildren();
      $("count").textContent = "Run to update results";
    };
    label.append(input);
    $("params").append(label);
  }
  $("run").disabled = info.kind === "insert";

  $("runLabel").textContent =
    info.kind === "command"
      ? "Insert row"
      : info.kind === "insert"
        ? "RowBinary client required"
        : "Run query ↵";
  if (auto && info.kind === "query") await execute();
}
async function execute() {
  if ($("run").disabled) return;
  const id = ++revision;
  $("run").disabled = true;
  $("count").textContent = "Running…";
  const r = await send({ action: "run", sql: sql(), bindings: values() });
  if (r.updated) {
    tables = r.tables;
    select(r.updated);
  }
  if (revision !== id) return;
  $("run").disabled = false;
  $("results").classList.remove("error");
  if (r.error) {
    $("count").textContent = "Failed";
    error("results", r.error);
    return;
  }
  $("count").textContent = r.updated
    ? "1 row inserted"
    : r.data.length + " " + (r.data.length === 1 ? "row" : "rows");
  if (r.data.length) grid("results", r.data, Object.keys(r.data[0]));
  else
    $("results").replaceChildren(
      el(
        "pre",
        $("runLabel").textContent === "Insert row"
          ? "Row inserted. Inspect the table preview."
          : "No matching rows.",
      ),
    );
}
$("run").onclick = execute;
document.onkeydown = (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !$("query").hidden) {
    e.preventDefault();
    execute();
  }
};
$("examples").onchange = () => {
  const index = $("examples").selectedIndex;
  queryTable = index === 3 ? "boundaries" : "events";
  editor.dispatch({
    changes: { from: 0, to: editor.state.doc.length, insert: examples[index] },
  });
  clearTimeout(debounce);
  $("params").replaceChildren();
  if (ready) {
    select(index === 3 ? "boundaries" : "events");
    check(true);
  }
};
for (const button of document.querySelectorAll("nav button"))
  button.onclick = () => {
    for (const other of document.querySelectorAll("nav button")) {
      other.setAttribute("aria-pressed", button === other);
      $(other.dataset.view).hidden = other !== button;
    }
    if (!$("migration").hidden && ready) openSchema();
    if (!$("backfill").hidden) batchEditor.requestMeasure();
    if (!$("query").hidden) {
      if (ready && selected !== queryTable) select(queryTable);
      editor.requestMeasure();
    }
  };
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
const state = await send({ action: "state" });
if (state.error) {
  window.engineStatus("Unavailable");
  error(
    "tables",
    "Could not load the samples. Try reloading in a recent version of Chrome.",
  );
  error("types", "The sample database is unavailable.");
} else {
  tables = state.tables;
  ready = true;
  select(queryTable);
  $("batch").disabled = false;
  await check(true);
}
