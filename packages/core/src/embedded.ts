import * as Effect from "effect/Effect";
import { DatabaseError, type DatabaseShape } from "./database.ts";
import { errorReason, schemaReason } from "./reasons.ts";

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
        new DatabaseError({
          operation,
          cause,
          // Replays report the statement instead of a failure about a value.
          reason: nativeReason(
            cause,
            operation === "rows" ? errorReason : schemaReason,
          ),
        }),
    }).pipe(Effect.withSpan("chDB." + operation));
  const command = (sql: string) =>
    request("command", () => {
      session.query(sql);
    });
  // A new session's database has the Overlay engine, which refuses views that
  // replace their table. Servers use Atomic. The session has its own temporary
  // directory, so nothing is lost. Keep the name, which queries may include.
  yield* command("DROP DATABASE default");
  yield* command("CREATE DATABASE default ENGINE = Atomic");
  return {
    command,
    append: (table: string, event: Record<string, string>) =>
      command(
        "INSERT INTO " +
          table +
          " FORMAT JSONEachRow\n" +
          JSON.stringify(event),
      ),
    rows: (sql: string, params: Record<string, string | null> = {}) =>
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
function nativeReason(
  cause: unknown,
  name: (code: number) => string | undefined,
) {
  if (
    !(cause instanceof Error) ||
    !("code" in cause) ||
    (cause.code !== "CHDB_QUERY" && cause.code !== "CHDB_SYNTAX")
  )
    return;
  const code = Number(
    ("clickhouseCode" in cause ? cause.clickhouseCode : undefined) ??
      /^Query failed: Code: (\d+)\./.exec(cause.message)?.[1],
  );
  return name(code);
}
