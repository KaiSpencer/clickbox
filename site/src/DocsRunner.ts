import { createSqlEditor } from "./services/Editor.ts";
import { connect } from "./services/Worker.ts";

type Info = {
  kind: "query" | "command" | "insert";
  types: Map<string, string>;
  columns: Map<string, string>;
};
type Failed = { error: string };
type Row = Record<string, string | null>;

const element = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = "",
  text = "",
) =>
  Object.assign(document.createElement(tag), { className, textContent: text });

// Values that find something in the sample tables. Any other parameter starts
// with a value that its type accepts.
const samples: Record<string, string> = {
  workspaceId: "7",
  environment: "prod",
  thresholdMs: "50",
  size: "20",
};
function sampleValue(name: string, type: string) {
  if (Object.hasOwn(samples, name)) return samples[name]!;
  if (type.startsWith("Array(")) return "[]";
  if (type === "Bool") return "false";
  return /^Enum\d*\('((?:[^'\\]|\\.)*)'/.exec(type)?.[1] ?? "";
}

function table(columns: Info["columns"], rows: readonly Row[]) {
  const result = element("table");
  const head = result.createTHead().insertRow();
  for (const [name, type] of columns) {
    const cell = element("th", "", name);
    cell.append(element("small", "", type));
    head.append(cell);
  }
  const body = result.createTBody();
  for (const row of rows) {
    const line = body.insertRow();
    for (const name of columns.keys())
      line.insertCell().textContent = row[name] ?? "NULL";
  }
  return result;
}

// The runner that is waiting for the database shows how far it is.
let waiting: ((status: string) => void) | undefined;
let listening = false;
function listen() {
  if (listening) return;
  listening = true;
  connect();
  // The playground can already show the same status.
  const previous = window.engineStatus;
  window.engineStatus = (status) => {
    previous?.(status);
    if (status !== "Ready") waiting?.(status);
  };
}

// Turns an example into an editor and shows its result below. The database is
// the playground's: sample rows, in the reader's browser.
export function createRunner(block: HTMLElement) {
  listen();
  const pre = block.querySelector("pre")!;
  const code = pre.querySelector("code")!;
  const original = code.textContent;
  const editing = element("div", "run-editor");
  const params = element("div", "run-params");
  const status = element("p", "run-status");
  status.role = "status";
  const results = element("div", "run-results");
  const reset = element("button", "run-reset", "Reset");
  reset.hidden = true;
  const footer = element("div", "run-footer");
  footer.append(status, reset);
  pre.after(editing, params, results, footer);
  pre.classList.add("replaced");

  let revision = 0;
  const inputs = new Map<string, HTMLInputElement>();
  const editor = createSqlEditor(
    editing,
    original,
    () => {
      // The copy button reads this element.
      code.textContent = editor.state.doc.toString();
      edited();
    },
    "Edit this example",
  );
  // Also drops the response of a run that is still going.
  function edited() {
    revision++;
    reset.hidden =
      code.textContent === original &&
      [...inputs].every(
        ([name, { value, dataset }]) =>
          value === sampleValue(name, dataset.type!),
      );
    say("Edited. Run it again to see the result.");
  }
  function say(text: string, failed = false) {
    status.textContent = text;
    status.classList.toggle("error", failed);
  }
  function showParams(types: Info["types"]) {
    for (const name of inputs.keys()) if (!types.has(name)) inputs.delete(name);
    const focused = params.querySelector<HTMLInputElement>("input:focus");
    params.replaceChildren();
    for (const [name, type] of types) {
      const label = element("label", "", name);
      let input = inputs.get(name);
      if (input?.dataset.type !== type) {
        input = element("input");
        input.dataset.type = type;
        input.value = sampleValue(name, type);
        input.oninput = edited;
        if (type.startsWith("Nullable(")) input.placeholder = "NULL";
        inputs.set(name, input);
      }
      label.append(element("small", "", type), input);
      params.append(label);
    }
    focused?.focus();
  }
  async function run() {
    const id = ++revision;
    const sql = editor.state.doc.toString();
    const current = () => id === revision;
    waiting = (text) => {
      if (current()) say(text);
    };
    say("Running…");
    try {
      const info = (await window.demoRequest({ sql })) as Info | Failed;
      if (!current()) return;
      if ("error" in info) throw Error(info.error);
      showParams(info.types);
      if (info.kind !== "query")
        throw Error("Only SELECT runs here. Try inserts in the playground.");
      const bindings = Object.fromEntries(
        [...inputs].map(([name, { value, dataset }]) => [
          name,
          !value && dataset.type!.startsWith("Nullable(") ? null : value,
        ]),
      );
      const result = (await window.demoRequest({
        action: "run",
        sql,
        bindings,
      })) as { data: Row[] } | Failed;
      if (!current()) return;
      if ("error" in result) throw Error(result.error);
      const { length } = result.data;
      results.replaceChildren(table(info.columns, result.data));
      say(`${length} ${length === 1 ? "row" : "rows"} from sample data`);
    } catch (error) {
      if (!current()) return;
      results.replaceChildren();
      say(error instanceof Error ? error.message : String(error), true);
    }
  }
  reset.onclick = () => {
    inputs.clear();
    editor.dispatch({
      changes: { from: 0, to: editor.state.doc.length, insert: original },
    });
    void run();
  };
  // Before the editor sees it, because it adds a line for this key.
  block.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Enter") return;
      const input = event.target instanceof HTMLInputElement;
      if (!input && !event.metaKey && !event.ctrlKey) return;
      if (event.target instanceof HTMLButtonElement) return;
      event.preventDefault();
      event.stopPropagation();
      void run();
    },
    true,
  );
  return { run, focus: () => editor.focus() };
}
