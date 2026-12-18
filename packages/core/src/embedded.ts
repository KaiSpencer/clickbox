import * as Effect from "effect/Effect";
import { DatabaseError, type DatabaseShape } from "./database.ts";

// Keep the native binding out of CLI and remote-only mapper processes.
export const openEmbedded = Effect.gen(function* () {
  const { Session } = yield* Effect.tryPromise(() => import("chdb")).pipe(
    Effect.withSpan("chDB.import"),
  );
  const session = yield* Effect.acquireRelease(
    Effect.try(() => new Session()).pipe(Effect.withSpan("chDB.session")),
    (db) => Effect.sync(() => db.close()),
  );
  const request = <A>(operation: string, run: () => A) =>
    Effect.try({
      try: run,
      catch: (cause) => new DatabaseError({ operation, cause }),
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
