import * as Effect from "effect/Effect";
import { DatabaseError, type DatabaseShape } from "./database.ts";

// Keep the native binding out of CLI and remote-only mapper processes.
export const openEmbedded = Effect.gen(function* () {
  const { Session } = yield* Effect.tryPromise({
    try: () => import("chdb"),
    catch: (cause) =>
      new DatabaseError({
        operation: "chdb.import",
        cause,
        reason:
          "chDB unavailable on " +
          process.platform +
          "/" +
          process.arch +
          ". Install native optional dependencies or use clickbox check --live with CLICKBOX_URL.",
      }),
  }).pipe(Effect.withSpan("chDB.import"));
  const session = yield* Effect.acquireRelease(
    Effect.try(() => new Session()).pipe(Effect.withSpan("chDB.session")),
    (db) => Effect.sync(() => db.close()),
  );
  const request = <A>(operation: string, run: () => A) =>
    Effect.try({
      try: run,
      catch: (cause) =>
        new DatabaseError({ operation, cause, reason: nativeReason(cause) }),
    }).pipe(Effect.withSpan("chDB." + operation));
  const command = (sql: string) =>
    request("command", () => {
      session.query(sql);
    });
  return {
    command,
    append: (table: string, event: Record<string, string>) =>
      command(
        "INSERT INTO " +
          table +
          " FORMAT JSONEachRow\n" +
          JSON.stringify(event),
      ),
    rows: (sql: string, params: Record<string, string> = {}) =>
      request("rows", () =>
        session
          .queryBind(sql, params, "JSONEachRow")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as unknown),
      ),
  } satisfies DatabaseShape;
});

// chDB 3.6 may only expose the server code in the message. Never forward
// native messages, which can include SQL, seed values or filesystem paths.
const schemaErrors = new Map<number, string>([
  [16, "NO_SUCH_COLUMN_IN_TABLE"],
  [42, "NUMBER_OF_ARGUMENTS_DOESNT_MATCH"],
  [44, "ILLEGAL_COLUMN"],
  [46, "UNKNOWN_FUNCTION"],
  [47, "UNKNOWN_IDENTIFIER"],
  [43, "ILLEGAL_TYPE_OF_ARGUMENT"],
  [386, "NO_COMMON_TYPE"],
  [456, "UNKNOWN_QUERY_PARAMETER"],
  [50, "UNKNOWN_TYPE"],
  [53, "TYPE_MISMATCH"],
  [57, "TABLE_ALREADY_EXISTS"],
  [60, "UNKNOWN_TABLE"],
  [62, "SYNTAX_ERROR"],
  [81, "UNKNOWN_DATABASE"],
  [179, "MULTIPLE_EXPRESSIONS_FOR_ALIAS"],
  [184, "ILLEGAL_AGGREGATION"],
  [215, "NOT_AN_AGGREGATE"],
] as const);
export const isSchemaReason = (reason: string) =>
  Array.from(schemaErrors.values()).some((name) => name === reason);
function nativeReason(cause: unknown) {
  if (
    !(cause instanceof Error) ||
    !("code" in cause) ||
    cause.code !== "CHDB_QUERY"
  )
    return;
  const code = Number(
    ("clickhouseCode" in cause ? cause.clickhouseCode : undefined) ??
      /^Query failed: Code: (\d+)\./.exec(cause.message)?.[1],
  );
  return schemaErrors.get(code);
}
