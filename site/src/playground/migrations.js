import { createSqlEditor, setEditorDiagnostics } from "../services/Editor.ts";
import { applyScenario } from "../../sample/scenarios.mjs";
export function migrations({
  $,
  defaults,
  send,
  grid,
  changed,
  selectTab,
  summary,
}) {
  const history = [];
  // Chapter 02. Every status, type, statement, risk and diagnostic shown here
  // comes from a worker response. Edits overlay the saved project.
  let saved = {},
    choice = {},
    result,
    resultRequest,
    phase = "current",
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
    fileView = createSqlEditor(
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
      callerView = createSqlEditor(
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
    phase = "loading";
    renderState();
    summary.schedule(delay);
  }
  async function refresh(signal) {
    const request = { action: "impact", files: Object.fromEntries(edits) };
    if (choice.rename) request.rename = choice.rename;
    if (choice.noRename) request.noRename = true;
    const response = await send(request, signal);
    if (signal.aborted) return;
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
    for (const id of ["impactPanel", "planBody", "report"])
      $(id).inert = loading;
    if (loading) {
      summary.checking();
      renderFileDiagnostics();
    }
    renderApply();
    renderRunBar();
    markGuide();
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
      summary.failed(
        first
          ? (first.file ? first.file + ": " : "") +
              first.code +
              " " +
              first.message.split("\n")[0]
          : result.error,
      );
      return;
    }
    summary.analyzed({
      ...result.impact.summary,
      typescript: Object.values(result.callers ?? {}).reduce(
        (total, caller) => total + (caller.diagnostics?.length ?? 0),
        0,
      ),
    });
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
          other &&
          !other.error &&
          (!was || was.sql !== f.sql || was.ts !== f.ts);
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
      box.append(
        node("p", "error", side.error.code + " " + side.error.message),
      );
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
    const { objects, columnsOnly, contracts, views, limitations } =
      result.impact;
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
        affected.length
          ? list
          : node("p", "none", "No saved file is affected."),
        unchanged.length ? toggle : undefined,
        rest,
      ),
    );
    if (views.length)
      parts.push(
        section(
          "Materialized views",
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
                    (after?.source ?? "?") +
                      " → " +
                      (after?.destination ?? "?"),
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
          ...plan.risks.map((r) =>
            node("li", "", node("b", "", "Warning "), r),
          ),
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
    phase = "loading";
    $("migration").inert = true;
    renderState();
    const response = await send(request);
    $("migration").inert = false;
    if (response.error) {
      show(response, request);
      $("applyNote").textContent = "Apply failed. " + response.error;
      return;
    }
    const { applied, tables: next, ...rest } = response;
    for (const [path, value] of edits) saved[path] = value;
    edits.clear();
    choice = {};
    const tables = next;
    changed(tables);
    history.push(...applied);
    $("log").textContent = history
      .map((s, i) => "✓  " + String(i + 1).padStart(3, "0") + "   " + s)
      .reverse()
      .join("\n");
    const target = /^ALTER TABLE (\w+) (?:ADD|MODIFY) COLUMN (\w+)/.exec(
      applied[0] ?? "",
    );
    const name =
      target?.[1] ?? /^CREATE TABLE (\w+)/.exec(applied[0] ?? "")?.[1];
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
    guideStep = guideStep === "review" ? "applied" : undefined;
    showAvailable();
    markGuide();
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
      setEditorDiagnostics(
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
      setEditorDiagnostics(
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
      [...$("runParams").querySelectorAll("input")].map((i) => [
        i.name,
        i.value,
      ]),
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
  // The guided example edits text through the shared scenarios.
  const steps = [...$("guide").querySelectorAll("[data-step]")];
  function markGuide() {
    const index = steps.findIndex(
      (b) =>
        b.dataset.step === (guideStep === "applied" ? "review" : guideStep),
    );
    steps.forEach((b, i) =>
      b.setAttribute("aria-pressed", String(i === index)),
    );
    $("runSlow").hidden =
      guideStep !== "applied" ||
      !exists("queries/observability/slow-traces.sql");
    const [note, next] = guide();
    $("guideNote").textContent = note;
    $("guideNext").hidden = !next;
    $("guideNext").textContent = next ?? "";
    $("guideDetails").hidden = !guideStep || guideStep === "applied";
  }
  // What the analysis of each step shows, and the action that follows it.
  function guide() {
    if (guideStep === "applied")
      return [
        "Applied. Run slow-traces to read the widened column from the sandbox.",
      ];
    if (steps[0].disabled)
      return ["The sandbox has changed since this example. Reset to run it."];
    if (!guideStep)
      return [
        "Change one column and see everything it affects, before anything runs.",
        "Start: widen the column",
      ];
    if (phase === "loading") return ["Checking every saved file…"];
    if (phase === "error") return ["The analysis failed. See Impact for why."];
    return {
      "widen-duration": [
        "Two things break. record-span.sql still binds a UInt32, and import-spans.ts still passes a number where a bigint is needed.",
        "Next: repair the insert",
      ],
      "repair-binding": [
        "record-span.sql matches the column again. Now TypeScript also flags its caller, record-span.ts, which passes a number.",
        "Next: repair the callers",
      ],
      "repair-callers": [
        "Nothing is broken. Every saved query, insert and caller matches the wider column.",
        "Next: review the migration",
      ],
      review: [
        "This is the migration the CLI generates. It can rewrite stored data, so the CLI asks for approval. Apply it to the sandbox to finish.",
      ],
    }[guideStep];
  }
  // An applied change removes the text that some examples edit.
  function showAvailable() {
    const available = (id) => {
      try {
        return !!applyScenario(saved, id);
      } catch {
        return false;
      }
    };
    for (const option of $("scenario").options)
      if (option.value) option.disabled = !available(option.value);
    for (const b of steps)
      b.disabled = !available(
        b.dataset.step === "review" ? "repair-callers" : b.dataset.step,
      );
  }
  const opens = {
    "widen-duration": "schema/spans.sql",
    "repair-binding": "commands/record-span.sql",
    "repair-callers": "commands/record-span.sql",
  };
  function useScenario(id) {
    const next = applyScenario(saved, id);
    edits.clear();
    for (const [path, value] of Object.entries(next))
      if (value !== saved[path]) edits.set(path, value);
    choice = {};
    const first = [...edits.keys()].find((p) => p.endsWith(".sql")) ?? openPath;
    openFile(opens[id] ?? first);
    schedule(0);
  }
  for (const b of steps)
    b.onclick = () => {
      const id = b.dataset.step;
      if (id === "review") {
        // Review the finished example, even when its repairs were skipped.
        if (guideStep !== "repair-callers" && guideStep !== "review")
          useScenario("repair-callers");
        guideStep = "review";
        markGuide();
        selectTab(1);
        $("preview").scrollIntoView({ block: "nearest" });
        return;
      }
      useScenario(id);
      guideStep = id;
      markGuide();
      selectTab(0);
    };
  $("guideNext").onclick = () => {
    const at = steps.findIndex((b) => b.dataset.step === guideStep);
    steps[at + 1].click();
    // The last step hides this button. Keep focus in the guide.
    if ($("guideNext").hidden && at === 2) steps[3].focus();
  };
  $("guideDetails").onclick = () => $("preview").scrollIntoView();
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
    showAvailable();
    openFile(openPath);
    show(sample.impact, { action: "impact", files: {} });
  }

  return {
    startImpact,
    refresh,
    changed: () => edits.size > 0 || history.length > 0,
    measure() {
      fileView?.requestMeasure();
      callerView?.requestMeasure();
    },
    impact() {
      selectTab(0);
    },
  };
}
