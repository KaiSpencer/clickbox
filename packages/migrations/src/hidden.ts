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
