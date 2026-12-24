import * as E from "effect/Effect";
import { ClickHouseLogLevel, createClient } from "@clickhouse/client";
import { text } from "node:stream/consumers";
import { startContainer } from "../../clickbox/src/testing/docker.ts";
import { withFile } from "./data-file.ts";
import type { FileFormat } from "./database.ts";
import { sendRows } from "./send-rows.ts";

export const server = E.gen(function* () {
  const { url, password } = yield* E.acquireRelease(
    E.tryPromise(() => startContainer()),
    (container) => E.promise(container.close),
  );
  return yield* E.acquireRelease(
    E.sync(() =>
      createClient({
        url,
        password,
        request_timeout: 60000,
        // Callers report errors. The client would also print their SQL.
        log: { level: ClickHouseLogLevel.OFF },
        // Repeated predicates otherwise reuse warmup granule exclusions and mask full scans.
        clickhouse_settings: {
          max_threads: 2,
          use_query_cache: 0,
          use_query_condition_cache: 0,
        },
      }),
    ),
    (c) => E.promise(() => c.close()),
  );
});
export const database = E.gen(function* () {
  const client = yield* server;
  const cmd = (
    database: string,
    query: string,
    query_params = {},
    settings: Record<string, string> = {},
  ) =>
    E.tryPromise((abort_signal) =>
      client.command({
        query,
        query_params,
        abort_signal,
        clickhouse_settings: {
          ...settings,
          wait_for_async_insert: 1,
          database,
        },
      }),
    );
  const rows = <T>(query: string, query_params = {}) =>
    E.tryPromise((abort_signal) =>
      client
        .query({ query, query_params, abort_signal, format: "JSONEachRow" })
        .then((r) => r.json<T>()),
    );
  const execute = (
    db: string,
    query: string,
    query_id: string,
    params: Record<string, unknown>,
  ) =>
    E.tryPromise((abort_signal) =>
      client
        .exec({
          query: query + "\nFORMAT JSONCompactEachRowWithNamesAndTypes",
          query_params: params,
          query_id,
          abort_signal,
          clickhouse_settings: {
            database: db,
            readonly: "1",
            max_result_rows: "100000",
            max_result_bytes: "16777216",
            max_execution_time: 45,
          },
        })
        .then((r) => text(r.stream)),
    );
  const insert = (
    database: string,
    table: string,
    file: string,
    format: FileFormat,
  ) =>
    withFile(file, (values) =>
      E.tryPromise((abort_signal) =>
        sendRows(client, table, values, format, abort_signal, {
          database,
          wait_for_async_insert: 1,
        }),
      ),
    );
  return { cmd, rows, execute, insert };
});
