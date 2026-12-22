type Node = { type: string; start: number; length: number; text: string };
export type TypedData = { nodes?: readonly Node[]; row?: string };

const escape = (s: string) =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
const highlight = (source: string) => {
  let html = "";
  let start = 0;
  for (const m of source.matchAll(
    /"[^"\n]*"|\b(?:SELECT|FROM|WHERE|ORDER BY|AS|import|from|const|await|function|return|yield|export|async|type|42n|UInt64|String)\b/g,
  )) {
    const tag = /^(?:42n|UInt64|String|")/.test(m[0]) ? "i" : "em";
    html += `${escape(source.slice(start, m.index))}<${tag}>${escape(m[0])}</${tag}>`;
    start = m.index + m[0].length;
  }
  return html + escape(source.slice(start));
};

// The build and the page both use this, so an example looks the same before and
// after its script has loaded.
export function typedCode(
  id: string,
  code: string,
  data: TypedData,
  focusable = true,
) {
  let html = "";
  let offset = 0;
  for (const node of (data.nodes || [])
    .filter((n) => n.type === "hover" || n.type === "error")
    .sort((a, b) => a.start - b.start)) {
    if (node.start < offset || !node.length) continue;
    const end = node.start + node.length;
    const text = code.slice(node.start, end);
    const name =
      node.type === "error"
        ? "invalid"
        : id === "sql" && text.toUpperCase() === "SELECT"
          ? "sql-keyword"
          : /^[A-Z]/.test(text)
            ? "type-name"
            : code[end] === "("
              ? "method"
              : code[end] === ":"
                ? "property"
                : "";
    const signature =
      id === "client"
        ? node.text.replace(
            /\{\n    insert:[\s\S]*?\n\}/g,
            "{ insert: …; execute: …; describe: …; stream: …; query: … }",
          )
        : node.text;
    const type =
      signature +
      (/\bRow\b/.test(signature) && data.row
        ? "\n\ntype Row = { " + data.row + " }"
        : "");
    html +=
      highlight(code.slice(offset, node.start)) +
      `<span${name && ` class="${name}"`} tabindex="${focusable ? 0 : -1}" data-start="${node.start}" data-type="${escape(type)}" aria-label="${escape(text + ", " + type)}">${escape(text)}</span>`;
    offset = end;
  }
  return html + highlight(code.slice(offset));
}
