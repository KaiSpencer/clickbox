import type { ClickHouseClient } from "@clickhouse/client";
import { decodeRows } from "./rows.ts";
import { definition, type Fields, type Scalar } from "./sql.ts";

export interface Query<P, R> {
  readonly sql: string;
  readonly params: Readonly<Fields>;
  stream(
    client: ClickHouseClient,
    params: P,
    signal?: AbortSignal,
  ): AsyncIterable<R>;
  run(client: ClickHouseClient, params: P, signal?: AbortSignal): Promise<R[]>;
}

export function query(
  sql: string,
  fields: Fields,
): Query<Record<string, Scalar>, Record<string, Scalar>> {
  const params = Object.freeze(fields);
  const bindings = Object.entries(params).map(([key, type]) => ({
    key,
    type,
    accepts: definition(type).accepts,
  }));
  async function* stream(
    client: ClickHouseClient,
    values: Record<string, Scalar>,
    abort_signal?: AbortSignal,
  ) {
    abort_signal?.throwIfAborted();
    const query_params = Object.fromEntries(
      bindings.map(({ key, type, accepts }) => {
        const value = values[key];
        if (!accepts(value))
          throw new TypeError("Expected " + type + " for " + key);
        return [key, value];
      }),
    );
    const response = await client.exec({
      query: sql + "\nFORMAT RowBinaryWithNamesAndTypes",
      query_params,
      abort_signal,
    });
    yield* decodeRows(response.stream);
  }
  return {
    sql,
    params,
    stream,
    run: (client, values, signal) =>
      Array.fromAsync(stream(client, values, signal)),
  };
}
