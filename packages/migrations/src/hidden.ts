import { editorTokens } from "@clickbox/core/lexer";
import * as Effect from "effect/Effect";

// ClickHouse, and the embedded one too, returns this text instead of a key or a
// password in a definition. It can be a whole literal or a part of a URL. With
// some functions, such as HMAC, the definition stays valid and would then
// compute with this text as the key.
const mark = "[HIDDEN]";

/** Whether this SQL has that text in a literal, not in a comment or a name. */
export const hidesValue = (sql: string) =>
  sql.includes(mark)
    ? editorTokens(sql).pipe(
        Effect.map((tokens) =>
          tokens.some(({ text }) => text.includes(mark) && !/^[`"]/.test(text)),
        ),
        Effect.orElseSucceed(() => true),
      )
    : Effect.succeed(false);

// The first argument of each call of a function that takes a key there, as byte
// offsets. ClickHouse hides all of it, whatever it is. In a table, `part` is the
// column and the clause that the call is in, so that a new one elsewhere shifts
// nothing. Pass only what ClickHouse printed: it puts no space after the name of
// a function, and one after the name of a table or a projection.
const keysIn = (sql: string, formerly: (column: string) => string) =>
  Effect.map(editorTokens(sql), (tokens) => {
    const found: { part: string; begin: number; end: number }[] = [];
    const isTable = tokens[1]?.text === "TABLE";
    // The first parenthesis opens the list of columns, whatever the table is called.
    const list = isTable ? tokens.findIndex(({ text }) => text === "(") : -1;
    let [depth, column, clause] = [0, "", ""];
    let inList = isTable;
    for (let i = Math.max(list, 0); i < tokens.length; i++) {
      const { text } = tokens[i]!;
      if (/^[([]$/.test(text)) depth++;
      if (/^[)\]]$/.test(text) && --depth === 0) [inList, column] = [false, ""];
      if (inList && depth === 1 && /^[(,]$/.test(text)) {
        const [first = "", second = ""] = [1, 2].map(
          (n) => tokens[i + n]?.text,
        );
        const other = /^(INDEX|PROJECTION|CONSTRAINT)$/.test(first);
        column = other
          ? `${first} ${second}`
          : formerly(first.replace(/^`|`$/g, ""));
        clause = "";
        // Its name can look like a clause.
        i += other ? 2 : 1;
        continue;
      }
      if (
        isTable &&
        depth === Number(inList) &&
        /^(DEFAULT|MATERIALIZED|ALIAS|EPHEMERAL|TTL|ENGINE|PARTITION|PRIMARY|ORDER|SAMPLE)$/.test(
          text,
        )
      )
        clause = text;
      const open = tokens[i + 1];
      if (
        !/^sipHash(64|128|128Reference)Keyed$/.test(text) ||
        open?.text !== "(" ||
        open.begin !== tokens[i]!.end
      )
        continue;
      const first = i + 2;
      let last = first;
      for (let nested = 0; last < tokens.length; last++) {
        const { text } = tokens[last]!;
        if (nested === 0 && /^[,)]$/.test(text)) break;
        if (/^[([]$/.test(text)) nested++;
        if (/^[)\]]$/.test(text)) nested--;
      }
      if (last === first || last === tokens.length) continue;
      found.push({
        part: column + " " + clause,
        begin: tokens[first]!.begin,
        end: tokens[last - 1]!.end,
      });
      depth++;
      i = last - 1;
    }
    return found;
  });

/**
 * A definition from the migrations, as this server would show it: without the
 * keys of these functions that the server hides. The embedded ClickHouse shows
 * them. Other functions have the same text on both sides.
 */
export const withoutKeys = Effect.fn("Hidden.withoutKeys")(function* (
  declared: string,
  live: string,
  // The name on the server of a column that is about to be renamed.
  formerly: (column: string) => string = (column) => column,
) {
  if (!live.includes(`Keyed('${mark}'`)) return declared;
  const here = yield* keysIn(declared, formerly);
  const there = yield* keysIn(live, (column) => column);
  const [bytes, shown] = [Buffer.from(declared), Buffer.from(live)];
  let result = "";
  let end = 0;
  for (const key of here) {
    const [ours, theirs] = [here, there].map((keys) =>
      keys.filter(({ part }) => part === key.part),
    );
    const other = theirs![ours!.indexOf(key)];
    if (
      ours!.length !== theirs!.length ||
      shown.toString("utf8", other!.begin, other!.end) !== `'${mark}'`
    )
      continue;
    result += bytes.toString("utf8", end, key.begin) + `'${mark}'`;
    end = key.end;
  }
  return result + bytes.toString("utf8", end);
});

/**
 * The first line of a statement, to print it. It leaves out what can hold a key
 * in SQL that the user wrote: every literal, and comments. Some functions, such
 * as sipHash64Keyed, take numbers as their key.
 */
export const shownStatement = (sql: string) =>
  editorTokens(sql).pipe(
    Effect.map((tokens) => {
      const bytes = Buffer.from(sql);
      let shown = "";
      let end = tokens[0]?.begin ?? 0;
      for (const token of tokens) {
        const gap = bytes.toString("utf8", end, token.begin);
        if (gap.includes("\n")) return shown + " …";
        const literal = /^['$]|^[a-z]'/i.test(token.text);
        shown +=
          (gap && " ") + (literal ? "'…'" : token.number ? "…" : token.text);
        end = token.end;
      }
      return shown;
    }),
    Effect.orElseSucceed(() => "a statement"),
  );

/** Which of these definitions or statements have it. */
export const hidingValues = <A extends { readonly sql: string }>(
  definitions: readonly A[],
) => Effect.filter(definitions, ({ sql }) => hidesValue(sql));

/** Why nothing is written or sent, and what to do instead. */
export const hiddenReason = (advice: string) =>
  `ClickHouse returns ${mark} instead of a value in this definition, such as a key or a password, so Clickbox does not know the value. ${advice}`;

/** What to do when a migration needs the value. */
export const byHand =
  "Run clickbox migrate create <name> and write this change there yourself, with the value in the statement.";

/** A migration that already has it, whoever wrote it. */
export const hiddenWarnings = (
  steps: readonly {
    readonly path: string;
    readonly target: string;
    readonly sql: string;
  }[],
) =>
  Effect.map(hidingValues(steps), (found) =>
    found.map(({ path, target }) => ({
      path,
      reason: `${target}: This statement has the text ${mark} where a key or a password may belong. See https://clickbox.dev/docs/recovery#a-key-that-became-hidden`,
    })),
  );
