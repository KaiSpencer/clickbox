import { registerEditor } from "./EditorScope.ts";
import { EditorState, type TransactionSpec } from "@codemirror/state";
import type { DecorationSet } from "@codemirror/view";
import type { CompletionContext, Completion } from "@codemirror/autocomplete";
import { renderHint } from "./Hint.ts";

import { Decoration, EditorView, hoverTooltip, keymap } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { autocompletion, acceptCompletion } from "@codemirror/autocomplete";
import { sql } from "@codemirror/lang-sql";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { StateEffect, StateField } from "@codemirror/state";
import { tags } from "@lezer/highlight";

type Hover = { start: number; length: number; text: string };
type Suggestion = Completion & { from: number; to: number };
function lookup(
  state: EditorState,
  method: "hover",
  at: number,
): Promise<Hover[]>;
function lookup(
  state: EditorState,
  method: "completion",
  at: number,
): Promise<Suggestion[]>;
async function lookup(
  state: EditorState,
  method: "hover" | "completion",
  at: number,
) {
  const items = await window
    .demoRequest({ sql: state.doc.toString(), method, at })
    .catch(() => []);
  return Array.isArray(items) ? items : [];
}
async function complete(ctx: CompletionContext) {
  if (
    !ctx.explicit &&
    !ctx.matchBefore(/(?:\w+|[.{]|(?:select|from|where|by|join)\s+)$/i)
  )
    return null;
  const items = await lookup(ctx.state, "completion", ctx.pos);
  if (!items[0] || ctx.aborted) return null;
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
        renderHint(dom, node.text);
        return { dom };
      },
    };
  },
  { hoverTime: 180 },
);
// Inline diagnostics from the worker, in editor (UTF-16) positions. An edit
// clears them: the next analysis decides what is still wrong.
const setDiagnostics = StateEffect.define<DecorationSet>();
const diagnostics = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects)
      if (effect.is(setDiagnostics)) return effect.value;
    return tr.docChanged ? Decoration.none : value;
  },
  provide: (field) => EditorView.decorations.from(field),
});
export const setEditorDiagnostics = (
  view: ReturnType<typeof createSqlEditor>,
  list: ReadonlyArray<{ from: number; to: number; message: string }>,
) => {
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
// Moving a column changes only its trailing comma.
const definition = (line: string) => line.trim().replace(/,$/, "");
export const createSqlEditor = (
  parent: HTMLElement,
  doc: string,
  change: () => void,
  label = "Edit SQL",
  {
    // Highlight lines that this text does not have.
    original,
  }: { original?: string } = {},
) => {
  let view: EditorView | undefined;
  let state = EditorState.create({
    doc,
    extensions: [
      sql(),
      history(),
      diagnostics,
      original === undefined
        ? []
        : EditorView.decorations.compute(["doc"], ({ doc }) => {
            const known = new Set(original.split("\n").map(definition));
            const marks = [];
            for (let i = 1; i <= doc.lines; i++) {
              const line = doc.line(i);
              if (!known.has(definition(line.text)))
                marks.push(
                  Decoration.line({ class: "cm-changed" }).range(line.from),
                );
            }
            return Decoration.set(marks);
          }),
      parent.id === "editor"
        ? EditorView.decorations.compute(["doc"], (state) => {
            const m = state.doc.toString().match(/\bAS\s+(\w+)/i);
            if (!m?.[1] || m.index === undefined) return Decoration.none;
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
      autocompletion({ override: [complete], activateOnTypingDelay: 120 }),
      keymap.of([
        { key: "Tab", run: acceptCompletion },
        ...defaultKeymap,
        ...historyKeymap,
      ]),
      hover,
      EditorView.updateListener.of((update) => {
        if (update.docChanged) change();
      }),
    ],
  });

  const destroy = registerEditor(parent, {
    resume() {
      view ??= new EditorView({ state, parent });
    },
    pause() {
      if (view) {
        state = view.state;
        view.destroy();
        view = undefined;
      }
    },
  });
  return {
    destroy,
    get state() {
      return view?.state ?? state;
    },
    dispatch(spec: TransactionSpec) {
      if (view) view.dispatch(spec);
      else state = state.update(spec).state;
    },
    focus: () => view?.focus(),
    requestMeasure: () => view?.requestMeasure(),
  };
};
