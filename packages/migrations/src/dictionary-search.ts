// Whether the definition of a dictionary can use another dictionary. Its query
// can go through anything that ClickHouse offers, so this does not interpret it:
// it looks for the name, and for everything that can hide a name. It finds too
// much rather than too little.

/** What the search needs to know about the server. */
export type Functions = {
  /** The names of the table functions, in lower case. */
  tables: ReadonlySet<string>;
  /** Functions that users made. The server does not show the text of programs. */
  users: readonly { name: string; sql: string | undefined }[];
};

const special: Record<string, string> = {
  n: "\n",
  r: "\r",
  t: "\t",
  b: " ",
  f: " ",
  v: " ",
  a: " ",
  e: " ",
  0: " ",
  N: "",
};
const code = (hex: string) => String.fromCharCode(parseInt(hex, 16));
// A query is text in a definition, and can have text in it again, so a name can
// have several levels of escapes. An address can also have `%64`.
function readings(sql: string) {
  const found: string[] = [];
  for (let text = sql; ;) {
    found.push(text);
    if (/%[\da-f]{2}/i.test(text))
      found.push(text.replace(/%([\da-f]{2})/gi, (_, hex) => code(hex)));
    const next = text.replace(/\\(?:x([\da-f]{2})|([^]))/gi, (_, hex, char) =>
      hex ? code(hex) : (special[char] ?? char),
    );
    if (next === text) return found;
    text = next;
  }
}

const plain = (name: string) => /^[\w$]+$/.test(name);
// Where one word ends is clear only for a plain name. Any other can be anywhere.
function has(text: string, name: string) {
  return plain(name)
    ? new RegExp(
        `(?<![\\w$])${name.replaceAll("$", "\\$")}(?![\\w$])`,
        "i",
      ).test(text)
    : text.toLowerCase().includes(name.toLowerCase());
}

// The first argument is text without anything to resolve, so it has the name.
const plainArgument = /^\s*\(\s*(\\*')[^'\\]*\1\s*[,)]/;
// With a comment before the parenthesis, or a quoted name.
const called = /^["`]?\s*(?:\(|\/\*|--|#|[^\0-\x7f])/;

// Everything in a text that can hide a name. `hidesInSource` has the rest. The
// text can have a password, so a reason never repeats it: it has only names that
// the server lists.
function hides(text: string, { tables }: Functions) {
  if (text.replaceAll(/PASSWORD '\[HIDDEN\]'/gi, "").includes("[HIDDEN]"))
    return "has a part that the server does not show";
  for (const { 0: word, index } of text.matchAll(/(?<![\w$])[\w$]+/g)) {
    const after = text.slice(index + word.length);
    if (/^(dict(get|has|isin)\w*|dictionary)$/i.test(word)) {
      if (!plainArgument.test(after))
        return "has a function such as dictGet() or dictionary() without a plain name after it";
    }
    // Such as merge(), whose argument is a pattern, and remote().
    else if (tables.has(word.toLowerCase()) && called.test(after))
      return `calls the table function ${word.toLowerCase()}`;
  }
  return undefined;
}

function search(
  sql: string,
  name: string,
  functions: Functions,
  seen: ReadonlySet<string> = new Set(),
): string | undefined {
  // Bytes that are not text, and characters that are written in several ways.
  if (/[^ -~]/.test(name)) return "cannot be searched for such a name";
  const texts = readings(sql);
  if (texts.some((text) => has(text, name))) return `contains "${name}"`;
  for (const text of texts) {
    const hidden = hides(text, functions);
    if (hidden) return hidden;
  }
  // The server puts the body of such a function into a view, but not into the
  // query of a dictionary.
  for (const user of functions.users) {
    if (seen.has(user.name) || !texts.some((text) => has(text, user.name)))
      continue;
    const reason = user.sql
      ? search(user.sql, name, functions, new Set([...seen, user.name]))
      : "is a program";
    if (reason) return `names the function ${user.name}, which ${reason}`;
  }
  return undefined;
}

// `SOURCE(MYSQL(` is not a call of mysql(). Only the last one that is not between
// quotes is the clause: an attribute can call a function with the name source.
function withoutKind(sql: string) {
  const clause = [
    ...sql.matchAll(
      /'(?:\\[^]|[^'\\])*'|`(?:\\[^]|[^`\\])*`|"(?:\\[^]|[^"\\])*"|\bSOURCE\s*\(\s*\w+\s*\(/gi,
    ),
  ].findLast(([found]) => /^source/i.test(found));
  return clause
    ? sql.slice(0, clause.index) +
        "SOURCE ((" +
        sql.slice(clause.index + clause[0].length)
    : sql;
}

const readable =
  /^(cassandra|clickhouse|file|http|jdbc|mongodb|mysql|null|odbc|postgresql|redis|yamlregexptree)$/i;
// The parts of a source that can hide a name.
function hidesInSource(source: {
  name: string;
  elements: { children: readonly { first: string }[] };
}) {
  // Such as EXECUTABLE.
  if (!readable.test(source.name))
    return `has the source ${source.name.toUpperCase()}, which can run anything`;
  return source.elements.children.some((e) => /^name$/i.test(e.first))
    ? "uses a named collection, which can have a query"
    : undefined;
}

/**
 * Why a dictionary may use the one with this name, or undefined if it cannot.
 * `source` is undefined if the definition cannot be read.
 */
export function mayUse(
  sql: string,
  source: Parameters<typeof hidesInSource>[0] | undefined,
  name: string,
  functions: Functions,
) {
  // Another database can have a dictionary with the same name.
  const body = withoutKind(sql.slice(Math.max(sql.indexOf("("), 0)));
  return (
    search(body, name, functions) ??
    (source
      ? hidesInSource(source)
      : "has a definition that Clickbox cannot read")
  );
}
