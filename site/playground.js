import { examples as queryExamples } from "./src/playground/Examples.ts";
import { columns } from "./src/playground/Columns.ts";
import { results } from "./src/playground/Results.ts";
import { summary } from "./src/playground/Summary.ts";
import { renderHint } from "./src/services/Hint.ts";
import { createSqlEditor } from "./src/services/Editor.ts";
import { mount } from "./src/mount.ts";
import { hydrateTabs, Preview, previewTabs } from "./src/Tabs.ts";
import {
  initialBindings,
  previewCode,
  previewTypes,
  readColumn,
  renamedColumn,
} from "./preview-code.js";
import { migrations } from "./src/playground/migrations.js";
import { backfill } from "./src/playground/Backfill.ts";
import { navigation } from "./src/playground/navigation.ts";

import { connect } from "./src/services/Worker.ts";

export async function init(page, router) {
  connect();
  const $ = (id) => page.querySelector("#" + id);
  const examples = (window.examples = JSON.parse(
    $("examples-data").textContent,
  ));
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
    revision = 0;

  const drafts = new Map();
  // The column app.ts reads, by original query. Only "Update app.ts" and
  // restoring the SQL change it, so an edited query can break its caller.
  const reads = new Map();
  let inserted = false,
    backfilled = false;
  const choices = await mount(queryExamples($, pickExample));
  function showChoice(title) {
    page.querySelector("#query h1").textContent = title;
    output.show();
  }
  let originalQuery = examples[0];
  let queryTable = "events",
    inferred;
  const editor = createSqlEditor($("editor"), examples[0], () => {
    drafts.set(choices.active() ?? queryTable, sql());

    revision++;
    checking();
    showActions();
    output.check();
  });
  const sql = () => editor.state.doc.toString();
  function showActions() {
    const edited = sql() !== originalQuery;
    $("restore").disabled = !edited;
    $("tryRename").hidden = edited || choices.active() !== 0;
  }
  $("tryRename").onclick = () =>
    replace(editor, sql().replace("AS label", "AS title"));
  const values = () =>
    Object.fromEntries(
      [...$("params").querySelectorAll("input")].map((i) => [i.name, i.value]),
    );
  window.engineStatus = (status) => {
    $("status").textContent = status === "Ready" ? "Ready" : "Starting…";
    $("status").classList.toggle("ok", status === "Ready");
  };
  $("reset").onclick = () => {
    const changed =
      drafts.size || inserted || backfilled || migration.changed();
    if (
      !changed ||
      confirm(
        "Reset the playground? This discards your changes in every chapter.",
      )
    )
      location.reload();
  };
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
  const output = await mount(
    results($, (auto, signal) => check(auto, undefined, signal)),
  );
  const showColumns = await mount(columns($));
  function select(name) {
    selected = name;
    $("tables").replaceChildren(
      ...[...tables.keys()].map((k) => new Option(k, k)),
    );
    $("tables").value = queryTable;
    const t = tables.get(queryTable);
    showColumns(queryTable, t.columns);
    output.source(t.total);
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
    choices.table(queryTable === "events" ? 0 : null);
    showChoice(
      queryTable === "events" ? "Typed query results" : "Query " + queryTable,
    );
    replace(
      editor,
      drafts.get(choices.active() ?? queryTable) ?? originalQuery,
    );

    output.check(true);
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
  page.addEventListener("dismiss-hints", hideHint);
  function bindHint(span, hint, plain) {
    span.tabIndex = 0;
    span.setAttribute("aria-describedby", "typeHint");
    span.onmouseenter =
      span.onfocus =
      span.onclick =
        () => {
          if (plain) tooltip.textContent = hint;
          else renderHint(tooltip, hint);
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
      if (token.error) span.classList.add("invalid");
      if (token.error || token.hint)
        bindHint(span, token.error ?? token.hint, !!token.error);
      fragment.append(span);
      at = end;
    }
    fragment.append(text.slice(at));
    $(target).replaceChildren(fragment);
  }
  async function renderImport(initialTokens) {
    clearHints();
    const id = annotation;
    const read = reads.get(originalQuery);
    const code = previewCode(inferred, values(), read?.name);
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
      showBreak();
      return;
    }
    decorate("importCode", code, tokens, 0);
    decorate("types", types, tokens, code.length + 1);
    const errors = tokens.filter((t) => t.error && t.end <= code.length);
    $("typeStatus").textContent = errors.length
      ? errors.length +
        (errors.length === 1 ? " TypeScript error" : " TypeScript errors")
      : matchMedia("(hover: hover)").matches
        ? "Hover for types"
        : "Tap for types";
    showBreak(errors[0]?.error, read);
  }
  // Explain a broken caller and offer the matching edit to app.ts.
  function showBreak(message, read) {
    $("typeStatus").classList.toggle("error", !!message);
    if (!message) return $("tsError").replaceChildren();
    const parts = [el("p", message)];
    const name =
      read &&
      !inferred.columns.has(read.name) &&
      renamedColumn(sql(), inferred.columns, read);
    if (name) {
      const fix = el("button", "Update app.ts to row." + name);
      fix.className = "primary";
      fix.onclick = () => {
        reads.set(originalQuery, { ...read, name });
        renderImport();
        editor.focus();
      };
      parts.push(fix);
    }
    $("tsError").replaceChildren(...parts);
  }
  async function send(payload, signal) {
    try {
      return await window.demoRequest(payload, signal);
    } catch (e) {
      return { error: e.message };
    }
  }
  // Start the delay after the editor debounce. Fast checks keep the last
  // preview on screen. A visible placeholder gets time to register.
  async function queryRequest(payload, id, signal) {
    const results = $("results");
    results.ariaBusy = "true";
    let shown;
    const timer = setTimeout(() => {
      if (signal?.aborted || id !== revision) return;
      shown = performance.now();
      if (!payload.action) {
        $("typeStatus").textContent = "Checking…";
        $("query").classList.add("checking");
      }
      output.status(payload.action ? "Running…" : "Checking…");
      if (results.classList.contains("pending")) return;
      const height = results.getBoundingClientRect().height;
      results.style.minHeight = height ? height + "px" : "";
      results.classList.remove("error");
      results.replaceChildren();
      results.classList.add("pending");
    }, 180);
    const response = await send(payload, signal);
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
  // Edits run on their own only when they read the small sample tables. Table
  // functions and system tables can be unbounded, so those wait for Run.
  function runsOnEdit(text) {
    if (
      /\b(?:system|numbers\w*|zeros\w*|generate\w*|range|sleep\w*)\b/i.test(
        text,
      )
    )
      return false;
    const known = new Set([
      ...tables.keys(),
      ...[...text.matchAll(/\b(\w+)\s+AS\s*\(/gi)].map((m) => m[1]),
    ]);
    return (
      [...text.matchAll(/\b(?:from|join)\s+([\w.]+)/gi)].every((m) =>
        known.has(m[1]),
      ) && [...$("params").querySelectorAll("input")].every((i) => i.value)
    );
  }
  function idleResults(message) {
    const results = $("results");
    const height = results.getBoundingClientRect().height;
    if (height) results.style.minHeight = height + "px";
    finishResults();
    results.replaceChildren(el("p", message));
    output.status("");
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
  async function check(auto = false, sample, signal) {
    const id = ++revision;
    if (!sample) checking();
    const info =
      sample?.info ?? (await queryRequest({ sql: sql() }, id, signal));
    if (signal?.aborted || id !== revision) return;
    const source = [...sql().matchAll(/\b(?:from|into)\s+(\w+)/gi)]
      .map((m) => m[1])
      .find((k) => tables.has(k));
    if (source && source !== queryTable) {
      queryTable = source;
      if (choices.active() === null) drafts.set(source, sql());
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
      showBreak();
      idleResults("Fix the SQL error to run this query.");
      error("types", info.error);
      output.status("Check failed");
      $("params").replaceChildren();
      return;
    }
    if (info.kind === "query" && sql() === originalQuery)
      reads.set(originalQuery, readColumn(sql(), info.columns));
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
        const id = ++revision;
        $("run").disabled = info.kind === "insert";
        if (info.kind === "query" && runsOnEdit(sql())) {
          $("results").ariaBusy = "true";
          setTimeout(() => {
            if (id === revision) execute(undefined, true);
          }, 300);
          return;
        }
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
    if (info.kind === "query" && (auto || runsOnEdit(sql())))
      await execute(sample?.result, true);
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
  async function execute(initialResult, auto = false) {
    if ($("run").disabled) return;
    const id = ++revision;
    $("run").disabled = true;
    if (!auto) output.show();
    if (inferred.kind === "command") $("params").inert = true;
    if ($("results").classList.contains("pending")) output.status("Running…");
    const r =
      initialResult ??
      (await queryRequest(
        { action: "run", sql: sql(), bindings: values() },
        id,
      ));
    if (r.updated) {
      inserted = true;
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
      output.status("Failed");
      error("results", r.error);
      return;
    }
    output.status(
      r.updated
        ? "1 row inserted"
        : r.data.length + " " + (r.data.length === 1 ? "row" : "rows"),
    );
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

    output.check(true);
  };
  $("run").onclick = () => execute();
  // Enter runs from a parameter. The editor needs it for new lines, so it
  // takes Ctrl or Command there. Capture it before the editor's own binding.
  $("query").addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Enter" || event.isComposing) return;
      const inEditor =
        $("editor").contains(event.target) && (event.ctrlKey || event.metaKey);
      if (!inEditor && !event.target.matches("#params input")) return;
      event.preventDefault();
      event.stopPropagation();
      execute();
    },
    true,
  );
  function pickExample(index, title, table, tip) {
    showChoice(title);
    queryTable = table;
    originalQuery = examples[index];
    replace(editor, drafts.get(index) ?? originalQuery);
    showActions();
    $("tip").textContent = tip;
    select(queryTable);
    output.check(true);
  }
  function measure(demo) {
    hideHint();
    if (demo === "migrations") migration.measure();
    if (demo === "backfills") batchEditor.requestMeasure();
    if (demo === "queries") {
      if (selected !== queryTable) select(queryTable);
      editor.requestMeasure();
    }
  }
  function replace(view, insert) {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert } });
  }
  const selectTab = await mount(
    hydrateTabs(
      Preview,
      "preview-tabs",
      previewTabs,
      (tab) => {
        for (const item of previewTabs) $(item.panel).hidden = item !== tab;
      },
      page,
    ),
  );
  const migration = migrations({
    $,
    selectTab,
    summary: await mount(summary($, (signal) => migration.refresh(signal))),
    defaults,
    send,
    grid,
    changed(next) {
      tables = next;
      select(queryTable);
    },
  });
  const batchEditor = await backfill({
    element: $,
    send,
    grid,
    changed(next, name) {
      backfilled = true;
      tables = next;
      select(name);
    },
  });
  $("retry").onclick = () => location.reload();
  let sync;
  async function start() {
    // Only the first render uses the pristine sample. All user actions go to
    // the fresh worker, which queues requests while it opens the database.
    const sample = JSON.parse($("initial-sample").textContent, (_, value) =>
      value?.$map ? new Map(value.$map) : value,
    );
    window.engineStatus("Starting…");
    const live = send({ action: "state" });
    tables = sample.tables;
    select(queryTable);

    migration.startImpact(sample);
    await check(true, sample);
    sync = await mount(navigation($, measure, migration.impact, router));
    if (page.isConnected) sync();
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
  return () => sync?.();
}
