import { createSqlEditor, setEditorDiagnostics } from "../services/Editor.ts";
import { applyScenario, scenarios } from "../../sample/scenarios.mjs";
import { command, output, planOptions } from "./cli.js";

// Chapter 02. Edit a schema file, then run `migrate generate` on it. The
// worker plans the migration with the CLI's own code.
const examples = {
  "add-column": "add_region",
  "rename-name": "rename_name",
  "drop-name": "drop_name",
  "widen-duration": "widen_duration",
};
export function migrations({ $, send, paint }) {
  let saved, path, editor, example;
  let typed = false,
    run = 0;
  const buttons = [...$("changes").querySelectorAll("button")];
  const text = () => editor.state.doc.toString();
  function node(tag, className, ...children) {
    const n = document.createElement(tag);
    if (className) n.className = className;
    n.append(...children);
    return n;
  }
  const edited = (id) => {
    const [file] = scenarios.find((s) => s.id === id).edits[0];
    return [file, applyScenario(saved, id)[file]];
  };
  const name = () => (example ? examples[example] : "my_change");

  // Clear the last run, so the terminal always matches the schema.
  function idle() {
    run++;
    example = Object.keys(examples).find((id) => {
      const [file, value] = edited(id);
      return file === path && value === text();
    });
    for (const button of buttons)
      button.setAttribute(
        "aria-pressed",
        String(button.dataset.change === example),
      );
    $("schemaRestore").disabled = text() === saved[path];
    $("generate").disabled = false;
    $("cli").replaceChildren(prompt([], "busy"));
    empty("The migration file appears here.");
  }
  function empty(message) {
    $("migrationPath").textContent = "migration.sql";
    $("migrationSql").replaceChildren(node("span", "hint", message));
    $("affects").hidden = true;
  }
  const prompt = (flags, className = "") =>
    node("p", ("command " + className).trim(), "$ " + command(name(), flags));

  function open(file, value) {
    path = file;
    $("schemaPath").textContent = path;
    editor?.destroy();
    editor = createSqlEditor(
      $("schemaEditor"),
      value,
      () => {
        typed = true;
        idle();
      },
      "Edit " + path,
      { original: saved[path] },
    );
    idle();
  }
  for (const button of buttons)
    button.onclick = () => open(...edited(button.dataset.change));
  $("schemaRestore").onclick = () => open(path, saved[path]);

  async function generate(flags) {
    const id = ++run;
    const terminal = $("cli");
    $("generate").disabled = true;
    // A rerun with another flag continues the same session.
    if (!flags.length) terminal.replaceChildren();
    terminal.querySelector(".next")?.remove();
    const line = prompt(flags, "busy");
    terminal.append(line);
    empty("Generating…");
    const response = await send({
      action: "impact",
      files: { [path]: text() },
      ...planOptions(flags),
    });
    if (id !== run) return;
    line.classList.remove("busy");
    $("generate").disabled = false;
    const result = output(response, name());
    terminal.append(
      node("p", result.error ? "error" : "", result.error ?? result.text),
    );
    if (result.next?.length)
      terminal.append(
        node(
          "div",
          "next",
          node("span", "", "Run it again with"),
          ...result.next.map((flag) => {
            const button = node("button", "", flag);
            button.onclick = () => generate([...flags, flag]);
            return button;
          }),
        ),
      );
    showErrors(response.diagnostics);
    if (!result.sql)
      return empty(
        result.error ? "No file was written." : "There is nothing to migrate.",
      );
    $("migrationPath").textContent = result.path;
    paint("migrationSql", result.sql.trimEnd());
    showAffected(response);
  }
  $("generate").onclick = () => generate([]);

  // Worker spans count UTF-8 bytes. The editor counts UTF-16 code units.
  function showErrors(diagnostics = []) {
    const bytes = new TextEncoder().encode(text());
    const at = (offset) =>
      new TextDecoder().decode(bytes.subarray(0, offset)).length;
    setEditorDiagnostics(
      editor,
      diagnostics
        .filter((d) => d.file === path && d.span)
        .map(({ span, message }) => ({
          from: at(span.start),
          to: at(span.start + span.length),
          message,
        })),
    );
  }

  function showAffected(response) {
    const items = affected(response);
    $("affects").hidden = !items.length;
    $("affectsTitle").textContent =
      "This also affects " +
      items.length +
      (items.length === 1 ? " saved file" : " saved files");
    $("affectsList").replaceChildren(
      ...items.map(({ file, status, label = status, detail }) =>
        node(
          "li",
          "",
          node("code", "", file),
          node("span", "status " + status, label),
          node("p", "", detail ?? ""),
        ),
      ),
    );
  }
  // One line per affected file, with errors first.
  function affected({ impact, callers }) {
    const typedFields = (side) => [
      ...(side?.params ?? []),
      ...(side?.row ?? []),
    ];
    const files = impact.contracts
      .filter((c) => c.status !== "unchanged")
      .map(({ file, status, before, after }) => {
        const old = new Map(typedFields(before).map((f) => [f.name, f]));
        const now = typedFields(after);
        return {
          file,
          status,
          detail:
            after?.error?.message ??
            [
              ...now
                .filter((f) => old.has(f.name) && old.get(f.name).sql !== f.sql)
                .map((f) => f.name + ": " + old.get(f.name).ts + " → " + f.ts),
              ...now
                .filter((f) => !old.has(f.name))
                .map((f) => "adds " + f.name + ": " + f.ts),
              ...[...old.keys()]
                .filter((key) => !now.some((f) => f.name === key))
                .map((key) => "removes " + key),
            ].join(", "),
        };
      });
    const broken = Object.entries(callers ?? {})
      .filter(([, caller]) => caller.diagnostics?.length)
      .map(([file, caller]) => ({
        file,
        status: "broken",
        label: "type error",
        detail: caller.diagnostics[0].text,
      }));
    const all = [...files, ...broken];
    const bad = (item) => ["broken", "invalid"].includes(item.status);
    return [...all.filter(bad), ...all.filter((item) => !bad(item))];
  }
  return {
    start(sample) {
      saved = sample.sample;
      open(...edited("add-column"));
    },
    changed: () => typed,
    measure: () => editor.requestMeasure(),
  };
}
