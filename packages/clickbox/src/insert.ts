import { driverError, queryId } from "./driver.ts";
import { randomUUID } from "node:crypto";
import { addAbortSignal, Readable } from "node:stream";
import {
  ClickHouseError,
  type ClickHouseClient,
  type ClickHouseSettings,
} from "@clickhouse/client";
import { encoder, type RowEncoder } from "./encode.ts";
import {
  InvalidParameter,
  MalformedResponse,
  UnsupportedType,
} from "./errors.ts";
import { insertFields, validNames, type Value } from "./sql.ts";
import { writer, type Writer, type WriterOptions } from "./writer.ts";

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
  /**
   * Groups rows from many calls into batches in this process. Close it before
   * the process exits, or its buffered rows are lost.
   */
  writer(client: ClickHouseClient, options: WriterOptions<R>): Writer<R>;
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
  // The driver stops watching the signal once the headers arrive.
  const cancel = () => result.close();
  if (signal.aborted) cancel();
  signal.throwIfAborted();
  signal.addEventListener("abort", cancel, { once: true });
  const fields = await result
    .json<{ name: string; type: string; default_type: string }>()
    .catch((e) => {
      if (e instanceof SyntaxError)
        throw new MalformedResponse("Invalid INSERT description", { cause: e });
      return driverError(e, signal);
    })
    .finally(() => signal.removeEventListener("abort", cancel));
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
  encoder?: RowEncoder;
  readonly controller: AbortController;
  readonly waiting: Set<PromiseWithResolvers<RowEncoder>>;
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
    const known = cache.get(client);
    if (known?.encoder) return known.encoder;
    const entry: Preparation = known ?? {
      controller: new AbortController(),
      waiting: new Set(),
    };
    // Not a shared promise: a cancelled caller must leave nothing behind on a
    // description that never arrives.
    const waiter = Promise.withResolvers<RowEncoder>();
    const abort = () => waiter.reject(signal!.reason);
    entry.waiting.add(waiter);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    if (!known) {
      cache.set(client, entry);
      void describe(client, entry);
    }
    try {
      return await waiter.promise;
    } finally {
      signal?.removeEventListener("abort", abort);
      entry.waiting.delete(waiter);
      if (!entry.waiting.size && signal?.aborted && !entry.encoder) {
        if (cache.get(client) === entry) cache.delete(client);
        entry.controller.abort();
      }
    }
  }
  async function describe(client: ClickHouseClient, entry: Preparation) {
    try {
      entry.encoder = await prepare(
        client,
        table,
        columns,
        entry.controller.signal,
      );
      for (const { resolve } of entry.waiting) resolve(entry.encoder);
    } catch (error) {
      if (cache.get(client) === entry) cache.delete(client);
      for (const { reject } of entry.waiting) reject(error);
    }
  }
  async function send(
    client: ClickHouseClient,
    encoder: RowEncoder,
    chunks: Buffer[],
    settings: ClickHouseSettings,
    signal?: AbortSignal,
  ) {
    const values = Readable.from(chunks, { objectMode: false });
    try {
      const result = await client.exec({
        ...queryId(sourceHash),
        query: sql,
        values,
        abort_signal: signal,
        clickhouse_settings: {
          ...settings,
          wait_end_of_query: 1,
          // A profile can turn this off, and a table can queue the rows although
          // the request asks not to. Success must mean that they are written.
          wait_for_async_insert: 1,
          input_format_with_names_use_header: 1,
          input_format_with_types_use_header: 1,
          input_format_skip_unknown_fields: 0,
          input_format_allow_errors_num: "0",
          input_format_allow_errors_ratio: 0,
        },
      });
      // The driver stops watching the signal once the headers arrive.
      if (signal) addAbortSignal(signal, result.stream);
      for await (const chunk of result.stream)
        if (chunk.length)
          throw new MalformedResponse("Unexpected INSERT response");
    } catch (e) {
      // Never replay a failed write. A newer preparation may already have
      // replaced this encoder while the request was in flight.
      if (
        e instanceof ClickHouseError &&
        cache.get(client)?.encoder === encoder
      )
        cache.delete(client);
      if (e instanceof MalformedResponse) throw e;
      driverError(e, signal);
    } finally {
      values.destroy();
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
      const encoder = await resolve(client, signal);
      signal?.throwIfAborted();
      const chunks = await encoder.encode(rows, signal);
      signal?.throwIfAborted();
      // Explicit because the server enables async inserts by default. The token
      // stops ClickHouse dropping equal rows from another call as a repeat.
      const settings = asyncInsert
        ? {
            async_insert: 1 as const,
            insert_deduplication_token: randomUUID(),
          }
        : { async_insert: 0 as const };
      await send(
        client,
        encoder,
        [encoder.header, ...chunks],
        settings,
        signal,
      );
    },
    writer: (client, options) =>
      writer(
        {
          ready: () => cache.get(client)?.encoder,
          prepare: (signal) => resolve(client, signal),
          // The token keeps a batch that equals an earlier one.
          send: (encoder, body, token, signal) =>
            send(
              client,
              encoder,
              [body],
              { async_insert: 0, insert_deduplication_token: token },
              signal,
            ),
        },
        options,
      ),
  };
}
