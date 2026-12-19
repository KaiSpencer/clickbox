export { isSchemaReason } from "./embedded.ts";
import { openEmbedded } from "./embedded.ts";
import type { ClickHouseClient } from "@clickhouse/client";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import { DatabaseError, type DatabaseShape } from "./database.ts";
export { DatabaseError, type DatabaseShape };
// Promise interop lives at the official driver's boundary. Keep SQL and
// credentials out of the operation names used for tracing.
function request<A>(
  operation: string,
  run: (signal: AbortSignal) => Promise<A>,
) {
  return Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new DatabaseError({
        operation,
        cause,
        reason:
          cause instanceof Error &&
          "type" in cause &&
          typeof cause.type === "string" &&
          /^[A-Z_]{2,80}$/.test(cause.type)
            ? cause.type
            : undefined,
      }),
  });
}
function adapter(client: ClickHouseClient): DatabaseShape {
  return {
    rows: Effect.fn("Database.rows")(function* (
      query: string,
      bindings: Record<string, string> = {},
      http?: () => Promise<Record<string, unknown>>,
    ) {
      const query_params = http ? yield* request("bindings", http) : bindings;
      const response = yield* request("query", (abort_signal) =>
        client.query({
          query,
          query_params,
          format: "JSONEachRow",
          abort_signal,
          clickhouse_settings: { readonly: "2" },
        }),
      );
      return yield* request("read", () => response.json<unknown>());
    }),
    command: (
      query: string,
      query_id?: string,
      query_params?: Record<string, string>,
    ) =>
      request("command", (abort_signal) =>
        client.command({
          query,
          query_id,
          query_params,
          abort_signal,
          clickhouse_settings: { wait_end_of_query: 1, async_insert: 0 },
        }),
      ).pipe(Effect.asVoid),
    append: (table: string, event: Record<string, string>) =>
      request("append", (abort_signal) =>
        client.insert({
          table,
          values: [event],
          abort_signal,
          format: "JSONEachRow",
          clickhouse_settings: { async_insert: 0 },
        }),
      ).pipe(Effect.asVoid),
  };
}

export class Database extends Context.Service<Database, DatabaseShape>()(
  "@clickbox/Database",
) {
  static chdb = Layer.effect(Database)(openEmbedded);
  static borrow(client: ClickHouseClient) {
    return Layer.succeed(Database)(adapter(client));
  }
  static connection(quiet: boolean) {
    return Layer.effect(Database)(
      Effect.gen(function* () {
        const url = yield* Config.Redacted("CLICKBOX_URL");
        const { connect } = yield* Effect.tryPromise(() => import("./http.ts"));
        const client = yield* Effect.acquireRelease(
          Effect.try({
            try: () => connect(Redacted.value(url), quiet),
            catch: (cause) =>
              new DatabaseError({ operation: "connect", cause }),
          }),
          (client) => Effect.promise(() => client.close()),
        );
        return adapter(client);
      }),
    );
  }
  static live = Database.connection(false);
}

// Only metadata reads are available to the analyzer.
export class AnalysisEngine extends Context.Service<
  AnalysisEngine,
  {
    rows: (
      query: string,
      bindings: Record<string, string>,
      http?: () => Promise<Record<string, unknown>>,
    ) => Effect.Effect<unknown[], DatabaseError>;
  }
>()("@clickbox/AnalysisEngine") {
  static remote = Layer.effect(AnalysisEngine)(
    Effect.map(Database, (db) => ({ rows: db.rows })),
  ).pipe(Layer.provide(Database.connection(true)));
}
