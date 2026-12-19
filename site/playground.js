const $ = (id) => document.getElementById(id);
const examples = window.examples;
const defaults = { workspaceId: "7", id: "8", name: "delivered" };
const el = (tag, text) => {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
};
const options = (target, items) =>
  $(target).replaceChildren(...items.map((x) => new Option(x, x)));
let tables = new Map(),
  selected = "events",
  revision = 0,
  planId = 0,
  debounce,
  ready = false,
  history = [];
const editor = window.createSqlEditor($("editor"), examples[0], () => {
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
    b.onclick = () => select(t.name);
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
  options("target", [...tables.keys()]);
  $("target").value = name;
  options(
    "old",
    tables.get(name).columns.map((c) => c[0]),
  );
  if (
    name === "events" &&
    tables.get(name).columns.some((c) => c[0] === "name")
  )
    $("old").value = "name";
  if (!$("migration").hidden) plan();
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
    if (!$("migration").hidden) plan();
    if (!$("query").hidden) editor.requestMeasure();
  };
const migration = () => ({
  action: "migrate",
  table: selected,
  column: $("column").value.trim(),
  type: $("type").value,
  rename: $("operation").value === "rename" ? $("old").value : "",
});
async function plan() {
  const id = ++planId;
  $("apply").disabled = true;
  if (!ready) return;
  const input = migration();
  const columns = tables
    .get(selected)
    .columns.map(([name, type]) => [
      name === input.rename ? input.column : name,
      type,
    ]);
  if (!input.rename) columns.push([input.column, input.type]);
  paint("desired", columns.map((c) => c.join(" ")).join("\n"));
  const result = await send(input);
  if (id !== planId) return;
  if (result.error) {
    error("plan", result.error);
    return;
  }
  paint("plan", result.sql);
  $("apply").disabled = false;
}
$("target").onchange = () => select($("target").value);
$("operation").onchange = () => {
  const rename = $("operation").value === "rename";
  $("oldLabel").hidden = !rename;
  $("typeLabel").hidden = rename;
  $("column").value = rename ? "display_name" : "country";
  plan();
};
for (const name of ["old", "type", "column"]) $(name).oninput = () => plan();
$("apply").onclick = async () => {
  $("apply").disabled = true;
  const input = migration();
  const result = await send({ ...input, apply: true });
  if (result.error) {
    error("plan", result.error);
    return;
  }
  tables = result.tables;
  history.push(result.sql);
  $("log").textContent = history
    .map((s, i) => "✓  00" + (i + 1) + "   " + s)
    .join("\n");
  $("column").value = input.rename ? "label" : "region";
  select(input.table);
  $("results").replaceChildren();
  $("count").textContent = "";
  const diagnostic = await send({ sql: sql() });
  $("check").textContent = diagnostic.error
    ? "Current query failed. Open Query to inspect the error."
    : "Applied · Current query passes";
  check(true);
};
paint(
  "batchSql",
  "INSERT INTO event_history\nSELECT id, workspace_id FROM events\nWHERE id >= {from:UInt64}\n  AND id < {to:UInt64}",
);
function checkpoints(n) {
  $("checkpoint").textContent = [1, 4]
    .map(
      (from, i) =>
        (i < n ? "✓ Complete" : "○ Pending ") +
        "    " +
        from +
        " ≤ id < " +
        (from + 3),
    )
    .join("\n");
}
checkpoints(0);
$("batch").onclick = async () => {
  $("batch").disabled = true;
  const result = await send({ action: "batch" });
  if (result.error) {
    error("checkpoint", result.error);
    return;
  }
  tables = result.tables;
  select("event_history");
  checkpoints(result.checkpoint);
  grid("copied", tables.get(selected).data, ["id", "workspace_id"]);
  $("batch").disabled = result.checkpoint === 2;
  $("batch").textContent =
    result.checkpoint === 2 ? "Complete" : "Resume backfill";
};
const state = await send({ action: "state" });
if (state.error) {
  window.engineStatus("Unavailable");
  error(
    "tables",
    "Use a browser with WebAssembly Memory64 support, such as recent Chrome.",
  );
  error("types", state.error);
} else {
  tables = state.tables;
  ready = true;
  select($("examples").selectedIndex === 3 ? "boundaries" : selected);
  $("batch").disabled = false;
  await check(true);
}
