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
// offsets. ClickHouse hides all of it, whatever it is.
const keysIn = (sql: string) =>
  Effect.map(editorTokens(sql), (tokens) => {
    const found: { begin: number; end: number }[] = [];
    for (let i = 0; i + 2 < tokens.length; i++) {
      if (!/^sipHash(64|128|128Reference)Keyed$/.test(tokens[i]!.text))
        continue;
      if (tokens[i + 1]!.text !== "(") continue;
      const first = i + 2;
      let last = first;
      for (let depth = 0; last < tokens.length; last++) {
        const { text } = tokens[last]!;
        if (depth === 0 && /^[,)]$/.test(text)) break;
        if (/^[([]$/.test(text)) depth++;
        if (/^[)\]]$/.test(text)) depth--;
      }
      if (last === first || last === tokens.length) continue;
      found.push({ begin: tokens[first]!.begin, end: tokens[last - 1]!.end });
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
) {
  if (!live.includes(`Keyed('${mark}'`)) return declared;
  const [here, there] = yield* Effect.all([keysIn(declared), keysIn(live)]);
  if (here.length !== there.length) return declared;
  const [bytes, shown] = [Buffer.from(declared), Buffer.from(live)];
  let result = "";
  let end = 0;
  for (const [i, key] of here.entries()) {
    const { begin, end: until } = there[i]!;
    if (shown.toString("utf8", begin, until) !== `'${mark}'`) continue;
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
