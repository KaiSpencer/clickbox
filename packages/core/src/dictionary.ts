// Reads CREATE DICTIONARY token by token. A source can hold a password, a URL or
// headers, and a parser repeats those in its errors. So this runs before any
// parser or server sees the statement, and accepts only what it knows. Whatever
// it refuses, it names from the lists below and never quotes.
type Token = {
  readonly text: string;
  readonly word: boolean;
  readonly number: boolean;
};
export type Dictionary = {
  readonly name: string;
  // Whether it is CREATE OR REPLACE.
  readonly replace: boolean;
  // The table of this database that it reads, if the source is ClickHouse.
  readonly table?: string;
  // The named collection of its source.
  readonly collection?: string;
  // The columns that it reads there.
  readonly columns: readonly string[];
  // What dictGet can ask for, with the types: all except the key and the range.
  readonly attributes: ReadonlyMap<string, string>;
  // What a lookup has to give: the kind of layout and the types of the key and
  // of the range.
  readonly key: string;
  // The tokens from SOURCE to its closing parenthesis.
  readonly source: readonly [from: number, to: number];
};

const remote = ["NAME", "TABLE", "DB", "SCHEMA", "WHERE", "UPDATE_LAG"];
const sources: Readonly<Record<string, readonly string[]>> = {
  CLICKHOUSE: ["NAME", "USER", "TABLE", "UPDATE_FIELD", "UPDATE_LAG"],
  POSTGRESQL: [...remote, "UPDATE_FIELD"],
  MYSQL: [...remote, "UPDATE_FIELD"],
  HTTP: ["NAME", "FORMAT"],
};
const otherSources = new Set(
  "CASSANDRA EXECUTABLE EXECUTABLE_POOL FILE JDBC MONGODB NULL ODBC REDIS YAMLREGEXPTREE YTSAURUS".split(
    " ",
  ),
);
// Only so that a refusal can name them.
const otherKeys = new Set(
  "PASSWORD USER URL HEADERS CREDENTIALS HOST PORT DB SCHEMA TABLE QUERY WHERE INVALIDATE_QUERY REPLICA SECURE FORMAT UPDATE_FIELD UPDATE_LAG CLOSE_CONNECTION SHARE_CONNECTION FAIL_ON_CONNECTION_LOSS SSL_CA SSL_CERT SSL_KEY URI OPTIONS CONNECTION_STRING".split(
    " ",
  ),
);
const layouts =
  /^(FLAT|(COMPLEX_KEY_)?((SPARSE_)?HASHED|HASHED_ARRAY|RANGE_HASHED)|IP_TRIE)$/;
const otherLayouts =
  /^((COMPLEX_KEY_)?(SSD_)?CACHE|(COMPLEX_KEY_)?DIRECT|REGEXP_TREE|POLYGON(_SIMPLE|_INDEX_(EACH|CELL))?)$/;

// These take the same kind of key.
const sameKey = /^(FLAT|(SPARSE_)?HASHED|HASHED_ARRAY)$/;

const statement = "CREATE DICTIONARY";
const plainName = /^[a-z_]\w*$/i;

class Refused {
  readonly reason: string;
  constructor(reason: string) {
    this.reason = reason;
  }
}

/**
 * What a dictionary is and reads, or why it is refused. The reason holds no part
 * of the statement except names from the lists above. A server also writes the
 * database before the name, and a replay uses SOURCE(NULL()), so allow those for a
 * live definition. ClickHouse keeps
 * a type as it was written, such as INT for Int32, so give the types of the
 * columns to compare two definitions.
 */
export function readDictionary(
  tokens: readonly Token[],
  live = false,
  types?: ReadonlyMap<string, string>,
): Dictionary | { readonly refused: string } {
  let i = 0;
  let clause = "the start";
  const keys = new Set<string>();
  const ranges = new Set<string>();
  const word = (at = i) =>
    tokens[at]?.word ? tokens[at].text.toUpperCase() : "";
  const refuse = (reason: string): never => {
    throw new Refused(reason);
  };
  const unreadable = () =>
    refuse(
      `Cannot read ${clause} of this ${statement}. Clickbox does not show the statement, because it can hold a password.`,
    );
  const expect = (text: string) => {
    if ((tokens[i]?.word ? word() : tokens[i]?.text) !== text) unreadable();
    i++;
  };
  const at = (text: string) => tokens[i]?.text === text;
  const string = () => {
    if (!/^'[^]*'$/.test(tokens[i]?.text ?? "")) unreadable();
    return tokens[i++]!.text.slice(1, -1);
  };
  const number = () => {
    if (!tokens[i]?.number) unreadable();
    i++;
  };
  const name = () => {
    const { text = "", word } = tokens[i] ?? {};
    const quoted = /^([`"])([^`"\\]+)\1$/.exec(text)?.[2];
    if (!word && quoted === undefined) unreadable();
    i++;
    return quoted ?? text;
  };
  const type = () => {
    if (!word()) unreadable();
    const from = i++;
    const read = () =>
      tokens
        .slice(from, i)
        .map((t) => t.text)
        .join(" ");
    if (!at("(")) return read();
    let depth = 0;
    do {
      const token = tokens[i];
      if (!token) return unreadable();
      if (token.text === "(") depth++;
      else if (token.text === ")") depth--;
      else if (
        !token.word &&
        !token.number &&
        !/^([,=-]|'[^]*'|`[^]*`)$/.test(token.text)
      )
        unreadable();
      i++;
    } while (depth);
    return read();
  };
  const literal = () => {
    if (at("[")) {
      i++;
      expect("]");
    } else if (word() === "NULL") i++;
    else if (at("-")) {
      i++;
      number();
    } else if (tokens[i]?.number) i++;
    else string();
  };

  const readSource = () => {
    const from = i++;
    expect("(");
    const kind = word();
    // Clickbox itself creates these for a replay. They hold nothing.
    if (live && kind === "NULL") {
      i++;
      for (const text of ["(", ")", ")"]) expect(text);
      return { from, to: i, columns: [] };
    }
    const allowed = Object.hasOwn(sources, kind) ? sources[kind]! : undefined;
    if (!allowed)
      return refuse(
        `${otherSources.has(kind) ? `SOURCE(${kind}(…))` : "This SOURCE"} is not supported. Use CLICKHOUSE, POSTGRESQL, MYSQL or HTTP.`,
      );
    i++;
    expect("(");
    const values = new Map<string, string>();
    while (!at(")")) {
      const key = word();
      if (!allowed.includes(key))
        return refuse(
          `SOURCE(${kind}(…)) cannot have ${otherKeys.has(key) ? key : "one of these options"}. ` +
            (kind === "CLICKHOUSE"
              ? "Clickbox supports a table of this database here, such as SOURCE(CLICKHOUSE(TABLE 'users')), with NAME or USER for the account. If the account needs a password, put it in a named collection on the server."
              : `Put the address and the credentials in a named collection on the server, and write SOURCE(${kind}(NAME my_collection …)).`),
        );
      if (values.has(key))
        return refuse(`SOURCE(${kind}(…)) has ${key} more than once.`);
      i++;
      // An identifier for a collection, and otherwise a plain value.
      if (key === "NAME" && !tokens[i]?.text.startsWith("'"))
        values.set(key, name());
      else if (key === "UPDATE_LAG") {
        number();
        values.set(key, "");
      } else values.set(key, string());
    }
    i++;
    expect(")");
    const collection = values.get("NAME");
    if (kind !== "CLICKHOUSE") {
      if (!values.has("NAME"))
        return refuse(
          `SOURCE(${kind}(…)) needs NAME with a named collection, which holds the address and the credentials on the server.`,
        );
      return { from, to: i, collection, columns: [] };
    }
    const table = values.get("TABLE");
    const field = values.get("UPDATE_FIELD");
    if (table === undefined || !plainName.test(table))
      return refuse(
        "SOURCE(CLICKHOUSE(…)) needs TABLE with the plain name of a table in this database.",
      );
    if (field !== undefined && !plainName.test(field))
      return refuse("UPDATE_FIELD must be the plain name of a column.");
    return {
      from,
      to: i,
      table,
      collection,
      columns: field === undefined ? [] : [field],
    };
  };
  const readLayout = () => {
    i++;
    expect("(");
    const kind = word();
    if (!layouts.test(kind))
      refuse(
        `${otherLayouts.test(kind) ? `LAYOUT(${kind}(…))` : "This LAYOUT"} is not supported. Use FLAT, HASHED, SPARSE_HASHED, HASHED_ARRAY, RANGE_HASHED or IP_TRIE, or the COMPLEX_KEY_ form of one.`,
      );
    i++;
    if (at("(")) {
      i++;
      while (!at(")")) {
        if (!word()) unreadable();
        i++;
        if (tokens[i]?.number) i++;
        else if (!/^\w+$/.test(string())) unreadable();
      }
      i++;
    }
    expect(")");
    const [, complex = "", plain = ""] = /^(COMPLEX_KEY_)?(.*)$/.exec(kind)!;
    return complex + (sameKey.test(plain) ? "" : plain);
  };
  const readLifetime = () => {
    i++;
    expect("(");
    if (tokens[i]?.number) i++;
    else
      while (word() === "MIN" || word() === "MAX") {
        i++;
        number();
      }
    expect(")");
  };
  const readKey = () => {
    i++;
    expect("KEY");
    const open = at("(");
    if (open) i++;
    do keys.add(name());
    while (at(",") && i++);
    if (open) expect(")");
  };

  try {
    expect("CREATE");
    const replace = word() === "OR";
    if (replace) {
      i++;
      expect("REPLACE");
    }
    expect("DICTIONARY");
    if (word() === "IF" && word(i + 1) === "NOT")
      refuse(
        "CREATE DICTIONARY IF NOT EXISTS is not supported, because ClickHouse then ignores the statement if anything has this name. Leave out IF NOT EXISTS.",
      );
    let target = name();
    if (at(".")) {
      if (!live)
        refuse("Database qualifiers are not supported on CREATE DICTIONARY.");
      i++;
      target = name();
    } else if (!live && !tokens[i - 1]!.word)
      refuse("Write the name of the dictionary without quotes.");
    clause = "the columns";
    expect("(");
    const columns = new Map<string, string>();
    do {
      const column = name();
      const written = type();
      columns.set(column, types?.get(column) ?? written);
      for (;;) {
        const option = word();
        if (option === "DEFAULT") {
          i++;
          literal();
        } else if (/^(HIERARCHICAL|INJECTIVE|IS_OBJECT_ID)$/.test(option)) i++;
        else if (option === "EXPRESSION")
          refuse("EXPRESSION is not supported in a dictionary.");
        else break;
      }
    } while (at(",") && i++);
    expect(")");
    let source: ReturnType<typeof readSource> | undefined;
    let layout = "";
    const seen = new Set<string>();
    while (i < tokens.length && !at(";")) {
      const next = word();
      clause = "the clauses";
      if (seen.has(next)) unreadable();
      seen.add(next);
      if (next === "SETTINGS")
        refuse("SETTINGS is not supported in a dictionary.");
      if (!/^(PRIMARY|SOURCE|LAYOUT|LIFETIME|RANGE|COMMENT)$/.test(next))
        unreadable();
      clause = next === "PRIMARY" ? "PRIMARY KEY" : next;
      if (next === "PRIMARY") readKey();
      if (next === "SOURCE") source = readSource();
      if (next === "LAYOUT") layout = readLayout();
      if (next === "LIFETIME") readLifetime();
      if (next === "RANGE") {
        i++;
        expect("(");
        while (word() === "MIN" || word() === "MAX") {
          i++;
          ranges.add(name());
        }
        expect(")");
      }
      if (next === "COMMENT") {
        i++;
        string();
      }
    }
    clause = "the end";
    if (at(";")) i++;
    if (i !== tokens.length) unreadable();
    const missing = ["PRIMARY", "SOURCE", "LAYOUT", "LIFETIME"].find(
      (word) => !seen.has(word),
    );
    if (missing || !source)
      return refuse(
        `A dictionary needs ${missing === "PRIMARY" ? "PRIMARY KEY" : missing}.`,
      );
    return {
      name: target,
      replace,
      ...(source.table !== undefined && { table: source.table }),
      ...(source.collection !== undefined && { collection: source.collection }),
      columns:
        source.table === undefined
          ? []
          : [...columns.keys(), ...source.columns],
      attributes: new Map(
        [...columns].filter(([name]) => !keys.has(name) && !ranges.has(name)),
      ),
      key: [
        layout,
        // ClickHouse reads a simple key as UInt64, whatever its type says.
        /^(RANGE_HASHED)?$/.test(layout)
          ? "UInt64" + ", UInt64".repeat(keys.size - 1)
          : typesOf(columns)(keys),
        typesOf(columns)(ranges),
      ].join(";"),
      source: [source.from, source.to],
    };
  } catch (error) {
    if (error instanceof Refused) return { refused: error.reason };
    throw error;
  }
}

const typesOf =
  (columns: ReadonlyMap<string, string>) => (names: ReadonlySet<string>) =>
    [...names].map((name) => columns.get(name) ?? "").join(", ");

type Lookups = Pick<Dictionary, "attributes" | "key">;
/**
 * What a new definition takes from those who use the old one: the attributes that
 * it does not have, or has with another type, and whether the key is another one.
 */
export const takenAway = (before: Lookups, after: Lookups) => ({
  key: before.key !== after.key,
  attributes: new Map(
    [...before.attributes].flatMap(([name, type]) =>
      after.attributes.get(name) === type
        ? []
        : [[name, { was: type, is: after.attributes.get(name) }] as const],
    ),
  ),
});

/**
 * Whether a statement that is not CREATE DICTIONARY has the source of one, for
 * example after a missing semicolon. A parser would then repeat it in its error.
 */
export const hidesSource = (tokens: readonly Token[]) =>
  tokens.some((_, i) => {
    const word = (at: number) =>
      tokens[at]?.word ? tokens[at].text.toUpperCase() : "";
    const kind = word(i + 2);
    return (
      (/^(CREATE|REPLACE|ATTACH)$/.test(word(i)) &&
        word(i + 1) === "DICTIONARY") ||
      (word(i) === "SOURCE" &&
        tokens[i + 1]?.text === "(" &&
        !!kind &&
        tokens[i + 3]?.text === "(")
    );
  });

const gap = String.raw`(?:\s|/\*[^]*?\*/|(?:--|#)[^\n]*(?:\n|$))*`;
const query = new RegExp(
  String.raw`^${gap}(?:\(${gap})*(?:SELECT|WITH|FROM|INSERT|EXPLAIN)\b`,
  "i",
);
// A definition can follow a query, and can have several mistakes. So one of its
// words is enough. A query that has one of them only loses its text in the error.
const definition =
  /\b(create|attach|dictionary|layout|lifetime|password|credentials|headers)\b/i;
/**
 * A parser repeats the SQL in its error. SQL that is no query can be a broken
 * definition of a dictionary with a password, so this keeps only the position,
 * the cause and what the parser expected.
 */
export function syntaxMessage(sql: string, message: string) {
  if (query.test(sql) && !definition.test(sql)) return message;
  // Any other error is about the syntax tree and has no SQL.
  if (!message.includes("Syntax error")) return message;
  const part = (pattern: RegExp) => pattern.exec(message)?.[0] ?? "";
  // Without the number, which can be a password without quotes.
  const number = part(/^Syntax error: Not a valid unsigned integer/);
  if (number) return number + ".";
  const place = /failed at position (\d+)/.exec(message)?.[1];
  return (
    part(
      /^([A-Z][a-z -]+ is not closed|Unrecognized token): (?=Syntax error)/,
    ) +
    "Syntax error" +
    (place ? ` at position ${place}` : "") +
    ". Clickbox does not show this SQL, because it can hold a password." +
    (part(/ Unmatched parentheses: '.' at position \d+ [a-z ]+\.$/) ||
      (sql.includes("Expected one of")
        ? ""
        : part(/ Expected one of: [\w ,-]+$/)))
  );
}
