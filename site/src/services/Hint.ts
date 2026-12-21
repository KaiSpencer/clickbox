// Hover text mixes TypeScript signatures with ClickHouse → TypeScript mappings.
// Preserve offsets, punctuation and whitespace without interpreting SQL as HTML.
export const renderHint = (target: HTMLElement, text: string) => {
  const fragment = document.createDocumentFragment();
  let at = 0;
  for (const match of text.matchAll(
    /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\b\d+n?\b|[a-zA-Z_$][\w$]*|→/g,
  )) {
    const word = match[0];
    const end = match.index + word.length;
    const token = document.createElement("span");
    token.textContent = word;
    if (
      /^(type|const|let|import|from|as|declare|readonly|keyof|typeof|extends|interface|function|→)$/.test(
        word,
      )
    )
      token.className = "hint-keyword";
    else if (
      /^(?:bigint|string|number|boolean|unknown|any|void|never|null|undefined|true|false)$|^['"0-9]/.test(
        word,
      )
    )
      token.className = "hint-value";
    else if (/^[A-Z]/.test(word)) token.className = "hint-type";
    else if (/^\s*\(/.test(text.slice(end))) token.className = "hint-method";
    else token.className = "hint-name";
    fragment.append(text.slice(at, match.index), token);
    at = end;
  }
  fragment.append(text.slice(at));
  target.replaceChildren(fragment);
};
