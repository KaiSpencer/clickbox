export { errorReason, isSchemaReason } from "./reasons.ts";
import { openEmbedded } from "./embedded.ts";
import type { ClickHouseClient, ClickHouseSettings } from "@clickhouse/client";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import {
  DatabaseError,
  type DatabaseShape,
  type FileFormat,
} from "./database.ts";
import { sendRows } from "./send-rows.ts";
import {
  needsNoPage,
  newerReadSettings,
  readSettings,
  refusedSetting,
} from "./read-settings.ts";
export { newerReadSettings, readSettings, refusedSetting };
export { DatabaseError, type DatabaseShape, type FileFormat };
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
          /^[A-Z][A-Z\d_]{1,79}$/.test(cause.type)
            ? cause.type
            : undefined,
      }),
  });
}
// The driver stops watching the signal once the headers are here. Without this, an
// interrupted read would keep its connection until the server has sent the rest.
const body = <A>(response: { json: () => Promise<A>; close: () => void }) =>
  request("read", (signal) => {
    signal.addEventListener("abort", () => response.close(), { once: true });
    return response.json();
  });
// DESCRIBE can evaluate scalar subqueries. Bound metadata work independently
// of application reads and migration execution.
const analysisLimits = {
  max_execution_time: 5,
  max_rows_to_read: "1000000",
  max_bytes_to_read: "67108864",
  max_memory_usage: "536870912",
  max_result_rows: "50000",
  max_threads: 2,
} as const;
// EXPLAIN reads no rows, but ClickHouse applies the read limits to the rows it
// would read. The others make the counts describe the table, not a replica or
// what an earlier query cached.
const explainSettings = {
  max_rows_to_read: "0",
  max_bytes_to_read: "0",
  enable_parallel_replicas: 0,
  use_query_condition_cache: 0,
} as const;
export const restrictAnalysis = Effect.fn("Analysis.restrict")(function* (
  db: DatabaseShape,
  joinUseNulls = false,
) {
  const settings = { ...analysisLimits, join_use_nulls: Number(joinUseNulls) };
  yield* db.command(
    "SET " +
      Object.entries(settings)
        .map(([k, v]) => k + " = " + v)
        .join(", "),
  );
  yield* db.command("SET readonly = 1");
  return { rows: db.rows };
});
// A table or the server can queue the rows of an INSERT although it asks not to.
// ClickHouse then computes defaults such as currentDatabase() in another session,
// so a journal row would belong to the wrong database. Without waiting, it also
// reports success before it has checked or written the rows. More data than the
// limit is never queued.
const direct = {
  async_insert: 0,
  async_insert_max_data_size: "0",
  wait_for_async_insert: 1,
} as const;
function adapter(
  client: ClickHouseClient,
  joinUseNulls?: boolean,
  mutationClient = client,
  planning = false,
  settings: Record<string, string | undefined> = {},
): DatabaseShape {
  // Without its value, the one from CLICKBOX_URL or of the user applies.
  const given = (all: Record<string, string | undefined>) =>
    Object.fromEntries(
      Object.entries(all).flatMap(([name, value]) =>
        value === undefined ? [] : [[name, value]],
      ),
    ) as Record<string, string>;
  // Only for reads. Statements that write keep the settings of the user.
  const read = (
    send: (
      settings: ClickHouseSettings,
      signal: AbortSignal,
    ) => ReturnType<typeof client.query<"JSONEachRow">>,
  ) => {
    const safe = {
      ...given({ ...readSettings, ...settings }),
      // Leaves out one from CLICKBOX_URL. Nothing can clear one of the user.
      filter: undefined,
    };
    return request("query", (signal) => send(safe, signal)).pipe(
      Effect.catchIf(needsNoPage, () =>
        request("query", (signal) =>
          send({ ...safe, ...newerReadSettings }, signal),
        ),
      ),
    );
  };
  return {
    withSettings: (more) =>
      adapter(client, joinUseNulls, mutationClient, planning, {
        ...settings,
        ...more,
      }),
    granted: Effect.fn("Database.granted")(function* (grant: string) {
      const response = yield* read((clickhouse_settings, abort_signal) =>
        client.query({
          query: "CHECK GRANT " + grant,
          format: "JSONEachRow",
          abort_signal,
          clickhouse_settings,
        }),
      );
      const [row] = (yield* body(response)) as { result: number }[];
      return row?.result === 1;
    }),
    rows: Effect.fn("Database.rows")(function* (
      query: string,
      bindings: Record<string, string | null> = {},
      http?: () => Promise<Record<string, unknown>>,
      query_id?: string,
    ) {
      const query_params = http ? yield* request("bindings", http) : bindings;
      const response = yield* read((safe, abort_signal) =>
        client.query({
          query,
          query_id,
          query_params,
          format: "JSONEachRow",
          abort_signal,
          clickhouse_settings: {
            ...safe,
            readonly: "2",
            ...(joinUseNulls === undefined
              ? {}
              : {
                  ...analysisLimits,
                  join_use_nulls: joinUseNulls ? (1 as const) : (0 as const),
                  ...(planning ? explainSettings : {}),
                }),
          },
        }),
      );
      return yield* body<unknown[]>(response);
    }),
    command: (
      query: string,
      query_id?: string,
      query_params?: Record<string, string>,
      synchronousMutation = false,
    ) =>
      request("command", (abort_signal) =>
        (synchronousMutation ? mutationClient : client).command({
          query,
          query_id,
          query_params,
          abort_signal,
          clickhouse_settings: {
            ...given(settings),
            wait_end_of_query: 1,
            ...direct,
            ...(synchronousMutation ? { mutations_sync: "1" as const } : {}),
          },
        }),
      ).pipe(Effect.asVoid),
    append: (table: string, event: Record<string, string>) =>
      request("append", (abort_signal) =>
        client.insert({
          table,
          values: [event],
          abort_signal,
          format: "JSONEachRow",
          clickhouse_settings: { ...given(settings), ...direct },
        }),
      ).pipe(Effect.asVoid),
    insert: (table, values, format) =>
      request("insert", (abort_signal) =>
        sendRows(client, table, values, format, abort_signal, {
          ...given(settings),
          wait_end_of_query: 1,
          ...direct,
        }),
      ).pipe(Effect.asVoid),
  };
}

// The driver rejects a bad URL before any request. Name only the parameter,
// never a value, so a mistyped secret cannot reach the terminal.
export function connectionHint(cause: unknown) {
  const message = cause instanceof Error ? cause.message : "";
  const unknown = /^Unknown URL parameters: ([\w.]+(?:, [\w.]+)*)$/.exec(
    message,
  )?.[1];
  if (unknown) return "Unknown CLICKBOX_URL parameters: " + unknown + ".";
  const key = /^"([\w.]+)" (?:has invalid|value) /.exec(message)?.[1];
  if (key) return "Invalid CLICKBOX_URL value for " + key + ".";
  if (/^ClickHouse URL (?:is malformed|protocol must be)/.test(message))
    return "Expected CLICKBOX_URL as http[s]://user:password@host:port/database.";
  return undefined;
}

// Each client closes with its scope.
const opener = Effect.fn("Database.opener")(function* (
  quiet: boolean,
  ignored?: RegExp,
) {
  const url = yield* Config.Redacted("CLICKBOX_URL");
  const { connect, withoutParameters } = yield* Effect.tryPromise(
    () => import("./http.ts"),
  );
  return (timeout?: number) =>
    Effect.acquireRelease(
      Effect.try({
        try: () => {
          const text = Redacted.value(url);
          return connect(
            ignored ? withoutParameters(text, ignored) : text,
            quiet,
            timeout,
          );
        },
        catch: (cause) => new DatabaseError({ operation: "connect", cause }),
      }),
      (client) => Effect.promise(() => client.close()),
    );
});

// Runs SELECTs with exactly the given settings, for accounts that refuse the
// ones that Database always sends. The caller has to keep them read-only.
export const reader = Effect.gen(function* () {
  // Parameters that add settings to every request.
  const client = yield* (yield* opener(
    true,
    /^(compression_response$|ch_|clickhouse_setting_)/,
  ))();
  return Effect.fn("Database.read")(function* (
    query: string,
    clickhouse_settings: ClickHouseSettings,
  ) {
    const response = yield* request("query", (abort_signal) =>
      client.query({
        query,
        abort_signal,
        clickhouse_settings,
        // Unlike JSONEachRow, no setting changes the layout of its rows.
        format: "JSON",
      }),
    );
    const { data } = yield* request("read", () => response.json<unknown>());
    return data;
  });
});

export class Database extends Context.Service<Database, DatabaseShape>()(
  "@clickbox/Database",
) {
  static chdb = Layer.effect(Database)(openEmbedded);
  static borrow(client: ClickHouseClient) {
    return Layer.succeed(Database)(adapter(client));
  }
  // "read" inspects and plans with the driver's default timeout, so a stalled
  // server fails fast. "write" waits for migration and backfill statements.
  // "apply" adds a client for synchronous column rewrites.
  static connection(
    quiet: boolean,
    joinUseNulls?: boolean,
    work: "read" | "write" | "apply" | "explain" = "write",
  ) {
    return Layer.effect(Database)(
      Effect.gen(function* () {
        const open = yield* opener(quiet);
        // Keep the driver defaults for analysis.
        const client = yield* open(
          joinUseNulls === undefined && work !== "read" ? 3_600_000 : undefined,
        );
        // Use a separate inactivity timeout for synchronous column mutations.
        const db = adapter(
          client,
          joinUseNulls,
          work === "apply" ? yield* open(30 * 60 * 1000) : client,
          work === "explain",
        );
        // A caller can reword the error of its own read, and would then hide which
        // setting the server refused. So ask once before all of them. Any other
        // error is left to the first real request. The short limit keeps a server
        // that does not answer from costing its timeout twice.
        yield* db.rows("SELECT 1").pipe(
          Effect.timeoutOption("5 seconds"),
          Effect.catchIf(
            (error) => refusedSetting(error) === undefined,
            () => Effect.void,
          ),
        );
        return db;
      }),
    );
  }
  static live = Database.connection(false);
}

// Only metadata reads are available to the analyzer.
export class AnalysisEngine extends Context.Service<
  AnalysisEngine,
  {
    readonly disabledFunctions?: ReadonlySet<string>;
    readonly samples?: Readonly<Record<string, string>>;
    rows: (
      query: string,
      bindings: Record<string, string | null>,
      http?: () => Promise<Record<string, unknown>>,
    ) => Effect.Effect<unknown[], DatabaseError>;
  }
>()("@clickbox/AnalysisEngine") {
  static remote = (joinUseNulls?: boolean, work?: "explain") =>
    Layer.effect(AnalysisEngine)(
      Effect.gen(function* () {
        const db = yield* Database;
        // Scalar UDF syntax is indistinguishable from builtins in the AST.
        // Check installed functions once per project without evaluating them.
        const functions = yield* db.rows(
          "SELECT name FROM system.functions WHERE origin != 'System'",
        );
        const disabledFunctions = new Set<string>();
        for (const fn of functions)
          if (
            fn &&
            typeof fn === "object" &&
            "name" in fn &&
            typeof fn.name === "string"
          )
            disabledFunctions.add(fn.name.toLowerCase());
        return { rows: db.rows, disabledFunctions };
      }),
    ).pipe(
      Layer.provide(Database.connection(true, joinUseNulls ?? false, work)),
    );
}
