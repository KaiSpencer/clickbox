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
    noFile();
  }
  function noFile() {
    $("migrationFile").hidden = true;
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
    // A rerun with another flag continues the same session.
    if (!flags.length) $("cli").replaceChildren();
    $("cli").querySelector(".next")?.remove();
    const line = prompt(flags, "busy");
    $("cli").append(line);
    await plan(flags, [], line);
  }
  // `renames` holds the answers given during this command.
  async function plan(flags, renames, line) {
    const id = ++run;
    $("generate").disabled = true;
    noFile();
    const options = planOptions(flags);
    if (renames.length)
      options.rename = [...(options.rename ?? []), ...renames];
    const response = await send({
      action: "impact",
      files: { [path]: text() },
      ...options,
    });
    if (id !== run) return;
    line.classList.remove("busy");
    $("generate").disabled = false;
    const result = output(response, name());
    showErrors(response.diagnostics);
    if (!result.ask) return finish(result);
    const answer = await ask(result.ask);
    if (id !== run) return;
    if (!answer.value) return finish(result);
    answer.line.classList.add("busy");
    await plan(
      flags,
      [...renames, result.ask.column + "=" + answer.value],
      answer.line,
    );

    function finish(result) {
      $("cli").append(node("p", "", result.error ?? result.text));
      if (result.next?.length)
        $("cli").append(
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
      if (!result.sql) return;
      $("migrationPath").textContent = result.path;
      paint("migrationSql", result.sql.trimEnd());
      $("migrationFile").hidden = false;
      showAffected(response);
    }
  }
  // Type an answer as in the CLI, or pick one of its suggestions.
  function ask({ text, candidates }) {
    return new Promise((resolve) => {
      const input = node("input", "");
      input.setAttribute("aria-label", text.trim());
      input.autocapitalize = "none";
      input.autocomplete = "off";
      input.spellcheck = false;
      const line = node("form", "question", text, input);
      const choices = node(
        "div",
        "next",
        ...candidates.map((name) => {
          const button = node("button", "", name);
          button.onclick = () => answer(name);
          return button;
        }),
      );
      function answer(value) {
        const done = node("p", "", text + value);
        line.replaceWith(done);
        choices.remove();
        resolve({ value, line: done });
      }
      line.onsubmit = (event) => {
        event.preventDefault();
        answer(input.value.trim());
      };
      $("cli").append(line, choices);
      // Focusing would open the keyboard over the terminal on a phone.
      if (matchMedia("(hover: hover)").matches)
        input.focus({ preventScroll: true });
    });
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
