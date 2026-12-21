import * as E from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { createClient } from "@clickhouse/client";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { text } from "node:stream/consumers";
const docker = (...args: string[]) =>
  E.tryPromise(() =>
    promisify(execFile)("docker", args).then((r) => r.stdout.trim()),
  );
const image =
  "clickhouse/clickhouse-server:26.8@sha256:9205f6c71a82f334da021f0cabfd8cfab1bdb0e5c249d36dbfc6d99f3801bceb";
export const server = E.gen(function* () {
  const password = randomUUID();
  const id = yield* E.acquireRelease(
    docker(
      "run",
      "--rm",
      "-d",
      "-p",
      "127.0.0.1::8123",
      "-e",
      "CLICKHOUSE_PASSWORD=" + password,
      image,
    ),
    (id) => docker("rm", "-f", id).pipe(E.orDie),
  );
  const url = yield* docker("port", id, "8123/tcp").pipe(
    E.flatMap((line) =>
      E.tryPromise(() => {
        if (!/^127\.0\.0\.1:\d+$/.test(line))
          throw Error("Waiting for local port");
        const url = "http://" + line;
        return fetch(url + "/ping", { signal: AbortSignal.timeout(1000) }).then(
          (res) => {
            if (!res.ok) throw Error("Waiting for ClickHouse");
            return url;
          },
        );
      }),
    ),
    E.retry({ times: 60, schedule: Schedule.spaced("300 millis") }),
  );
  return yield* E.acquireRelease(
    E.sync(() =>
      createClient({
        url,
        password,
        request_timeout: 60000,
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
  const cmd = (database: string, query: string, query_params = {}) =>
    E.tryPromise((abort_signal) =>
      client.command({
        query,
        query_params,
        abort_signal,
        clickhouse_settings: { database },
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
    format: "CSV" | "JSONEachRow" | "Parquet",
  ) =>
    E.tryPromise((abort_signal) =>
      client.insert({
        table,
        format,
        values: createReadStream(file),
        abort_signal,
        clickhouse_settings: { database },
      }),
    );
  return { cmd, rows, execute, insert };
});
