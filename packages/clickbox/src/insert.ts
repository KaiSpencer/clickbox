import { driverError, queryId } from "./driver.ts";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { ClickHouseError, type ClickHouseClient } from "@clickhouse/client";
import { encoder } from "./encode.ts";
import {
  InvalidParameter,
  MalformedResponse,
  UnsupportedType,
} from "./errors.ts";
import { insertFields, validNames, type Value } from "./sql.ts";

export interface InsertOptions {
  readonly signal?: AbortSignal;
  /**
   * Let ClickHouse group this request with others before it writes a part.
   * The call still waits until the rows are flushed.
   */
  readonly asyncInsert?: boolean;
}

export interface Insert<R> {
  readonly sql: string;
  readonly columns: readonly string[];
  insert(
    client: ClickHouseClient,
    rows: readonly R[],
    options?: AbortSignal | InsertOptions,
  ): Promise<void>;
  invalidate(client: ClickHouseClient): void;
}

async function prepare(
  client: ClickHouseClient,
  table: string,
  columns: readonly string[],
  signal: AbortSignal,
) {
  const result = await client
    .query({
      query:
        "DESCRIBE TABLE `" +
        table +
        "` SETTINGS print_pretty_type_names=0," +
        " describe_compact_output=0, describe_include_subcolumns=0," +
        " describe_include_virtual_columns=0, describe_extend_object_types=0",
      format: "JSONEachRow",
      abort_signal: signal,
      clickhouse_settings: { readonly: "2" },
    })
    .catch((e) => driverError(e, signal));
  const fields = await result
    .json<{ name: string; type: string; default_type: string }>()
    .catch((e) => {
      if (e instanceof SyntaxError)
        throw new MalformedResponse("Invalid INSERT description", { cause: e });
      return driverError(e, signal);
    });
  if (
    !Array.isArray(fields) ||
    fields.some(
      (f) =>
        !f ||
        typeof f.name !== "string" ||
        typeof f.type !== "string" ||
        typeof f.default_type !== "string",
    ) ||
    new Set(fields.map((f) => f.name)).size !== fields.length
  )
    throw new MalformedResponse("Invalid INSERT column metadata");
  return encoder(insertFields(table, columns, fields));
}

type Preparation = {
  encode?: ReturnType<typeof encoder>;
  controller: AbortController;
  waiting: number;
  ready: ReturnType<typeof prepare>;
};

export function insert(
  table: string,
  names: readonly string[],
  { sourceHash }: { sourceHash?: string } = {},
): Insert<Record<string, Value>> {
  const columns = Object.freeze([...names]);
  if (
    !validNames(columns) ||
    ![table, ...columns].every(
      (n) => typeof n === "string" && /^[a-z_]\w*$/i.test(n),
    )
  )
    throw new UnsupportedType(
      "Expected a simple table and explicit unique INSERT columns",
    );
  const sql =
    "INSERT INTO `" +
    table +
    "` (`" +
    columns.join("`, `") +
    "`) FORMAT RowBinaryWithNamesAndTypes";
  const cache = new WeakMap<ClickHouseClient, Preparation>();
  // Concurrent callers share only the description. Cancelling the last waiter
  // aborts it, without cancelling any other caller's write.
  async function resolve(client: ClickHouseClient, signal?: AbortSignal) {
    let entry = cache.get(client);
    if (!entry) {
      const controller = new AbortController();
      entry = {
        controller,
        waiting: 0,
        ready: prepare(client, table, columns, controller.signal),
      };
      cache.set(client, entry);
      const pending = entry;
      entry.ready.then(
        (encode) => {
          pending.encode = encode;
        },
        () => {
          if (cache.get(client) === pending) cache.delete(client);
        },
      );
    }
    if (entry.encode) return entry.encode;
    entry.waiting++;
    const { promise, reject } = Promise.withResolvers<never>();
    const abort = () => reject(signal!.reason);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      return await (signal
        ? Promise.race([entry.ready, promise])
        : entry.ready);
    } finally {
      signal?.removeEventListener("abort", abort);
      if (--entry.waiting === 0 && signal?.aborted && !entry.encode) {
        if (cache.get(client) === entry) cache.delete(client);
        entry.controller.abort();
      }
    }
  }
  return {
    sql,
    columns,
    invalidate(client) {
      cache.delete(client);
    },
    async insert(client, rows, options = {}) {
      const { signal, asyncInsert = false }: InsertOptions =
        "throwIfAborted" in options ? { signal: options } : options;
      signal?.throwIfAborted();
      if (!Array.isArray(rows))
        throw new InvalidParameter("Expected an array of INSERT rows");
      if (!rows.length) return;
      const encode = await resolve(client, signal);
      signal?.throwIfAborted();
      const chunks = await encode(rows, signal);
      signal?.throwIfAborted();
      const values = Readable.from(chunks, { objectMode: false });
      try {
        const result = await client.exec({
          ...queryId(sourceHash),
          query: sql,
          values,
          abort_signal: signal,
          clickhouse_settings: {
            // Both are explicit because the server enables async inserts by
            // default and a profile can turn off waiting. The token stops
            // ClickHouse dropping equal rows from another call as a repeat.
            ...(asyncInsert
              ? {
                  async_insert: 1,
                  wait_for_async_insert: 1,
                  insert_deduplication_token: randomUUID(),
                }
              : { async_insert: 0 }),
            wait_end_of_query: 1,
            input_format_with_names_use_header: 1,
            input_format_with_types_use_header: 1,
            input_format_skip_unknown_fields: 0,
            input_format_allow_errors_num: "0",
            input_format_allow_errors_ratio: 0,
          },
        });
        for await (const chunk of result.stream)
          if (chunk.length)
            throw new MalformedResponse("Unexpected INSERT response");
      } catch (e) {
        // Never replay a failed write. A newer preparation may already have
        // replaced this encoder while the request was in flight.
        if (
          e instanceof ClickHouseError &&
          cache.get(client)?.encode === encode
        )
          cache.delete(client);
        if (e instanceof MalformedResponse) throw e;
        driverError(e, signal);
      } finally {
        values.destroy();
      }
    },
  };
}
