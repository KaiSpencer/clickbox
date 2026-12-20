import { Decoration, EditorView, hoverTooltip, keymap } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { autocompletion, acceptCompletion } from "@codemirror/autocomplete";
import { sql } from "@codemirror/lang-sql";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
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
window.createSqlEditor = (parent, doc, change, label = "Edit SQL") =>
  new EditorView({
    parent,
    doc,
    extensions: [
      sql(),
      history(),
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
