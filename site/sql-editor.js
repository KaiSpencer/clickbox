import { Decoration, EditorView, hoverTooltip, keymap } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { autocompletion, acceptCompletion } from "@codemirror/autocomplete";
import { sql } from "@codemirror/lang-sql";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { StateEffect, StateField } from "@codemirror/state";
import { tags } from "@lezer/highlight";

async function lookup(state, method, at) {
  if (window.demoRequest)
    return window
      .demoRequest({ sql: state.doc.toString(), method, at })
      .catch(() => []);
  const response = await fetch("/sql", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sql: state.doc.toString(), method, at }),
  });
  return response.ok ? response.json() : [];
}
async function complete(ctx) {
  if (
    !ctx.explicit &&
    !ctx.matchBefore(/(?:\w+|[.{]|(?:select|from|where|by|join)\s+)$/i)
  )
    return null;
  const items = await lookup(ctx.state, "completion", ctx.pos);
  if (!items.length || ctx.aborted) return null;
  return { from: items[0].from, to: items[0].to, options: items };
}
const hover = hoverTooltip(
  async (view, pos, side) => {
    const [node] = await lookup(
      view.state,
      "hover",
      side < 0 && pos ? pos - 1 : pos,
    );
    if (!node) return null;
    return {
      pos: node.start,
      end: node.start + node.length,
      above: true,
      create() {
        const dom = document.createElement("div");
        dom.className = "sql-tip";
        window.renderHint(dom, node.text);
        return { dom };
      },
    };
  },
  { hoverTime: 180 },
);
// Inline diagnostics from the worker, in editor (UTF-16) positions. An edit
// clears them: the next analysis decides what is still wrong.
const setDiagnostics = StateEffect.define();
const diagnostics = StateField.define({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects)
      if (effect.is(setDiagnostics)) return effect.value;
    return tr.docChanged ? Decoration.none : value;
  },
  provide: (field) => EditorView.decorations.from(field),
});
window.setEditorDiagnostics = (view, list) => {
  const length = view.state.doc.length;
  const marks = [];
  for (const { from, to, message } of list) {
    const start = Math.min(Math.max(from, 0), length);
    let end = Math.min(Math.max(to, start), length);
    // Mark at least one character so an empty span stays visible.
    if (end === start)
      end = Math.min(start + 1, length) > start ? start + 1 : start;
    if (end === start) continue;
    marks.push(
      Decoration.mark({
        class: "cm-diagnostic",
        attributes: { title: message },
      }).range(start, end),
    );
  }
  view.dispatch({
    effects: setDiagnostics.of(Decoration.set(marks, true)),
  });
};
window.createSqlEditor = (
  parent,
  doc,
  change,
  label = "Edit SQL",
  { plain = false } = {},
) =>
  new EditorView({
    parent,
    doc,
    extensions: [
      plain ? [] : sql(),
      history(),
      diagnostics,
      parent.id === "editor"
        ? EditorView.decorations.compute(["doc"], (state) => {
            const m = state.doc.toString().match(/\bAS\s+(\w+)/i);
            if (!m) return Decoration.none;
            const end = m.index + m[0].length;
            return Decoration.set([
              Decoration.mark({ class: "alias" }).range(end - m[1].length, end),
            ]);
          })
        : [],
      EditorView.lineWrapping,
      EditorView.contentAttributes.of({ "aria-label": label }),
      syntaxHighlighting(
        HighlightStyle.define([
          { tag: tags.keyword, color: "#ffda67" },
          { tag: [tags.string, tags.number, tags.typeName], color: "#abe3b4" },
        ]),
      ),
      plain
        ? []
        : autocompletion({ override: [complete], activateOnTypingDelay: 120 }),
      keymap.of([
        { key: "Tab", run: acceptCompletion },
        ...defaultKeymap,
        ...historyKeymap,
      ]),
      plain ? [] : hover,
      EditorView.updateListener.of((update) => {
        if (update.docChanged) change();
      }),
    ],
  });
