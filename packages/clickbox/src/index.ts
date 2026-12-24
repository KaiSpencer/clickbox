import {
  driverError,
  exceptionTag,
  queryId,
  withoutException,
} from "./driver.ts";
import { parameters } from "./bindings.ts";
import { type ClickHouseClient } from "@clickhouse/client";
import { decodeRows } from "./rows.ts";
import {
  descriptionRequest,
  resultType,
  definition,
  validNames,
  wireType,
  hasEnum,
  queryType,
  type Fields,
  type Value,
} from "./sql.ts";

import { UnsupportedType, MalformedResponse, isQueryError } from "./errors.ts";
export * from "./errors.ts";

export * from "./insert.ts";
export type { Writer, WriterOptions } from "./writer.ts";
async function* responseBytes(
  source: AsyncIterable<Buffer>,
  signal?: AbortSignal,
) {
  try {
    yield* source;
  } catch (cause) {
    driverError(cause, signal);
  }
}

export interface Query<P, R> {
  readonly joinUseNulls?: boolean;
  /** Identifies the imported .sql file in query IDs. */
  readonly sourceHash?: string;
  readonly sql: string;
  readonly params: Readonly<Fields>;
  stream(
    client: ClickHouseClient,
    params: P,
    signal?: AbortSignal,
  ): AsyncIterable<R>;
  run(client: ClickHouseClient, params: P, signal?: AbortSignal): Promise<R[]>;
}

export interface Command<P> {
  readonly sql: string;
  readonly params: Readonly<Fields>;
  execute(
    client: ClickHouseClient,
    params: P,
    signal?: AbortSignal,
  ): Promise<void>;
}

// SQL imports carry the analyzer's executable statement. Raw SQL has no
// verified parameter spans and cannot safely opt into transport conversions.
type Statement =
  | string
  | { readonly compiled: string; readonly sourceHash?: string };
function statementText(statement: Statement, fields: Fields) {
  if (typeof statement !== "string") return statement.compiled;
  for (const [key, name] of Object.entries(fields)) {
    const type = definition(name);
    if (wireType(type) !== queryType(type))
      throw new UnsupportedType(
        "Parameter " +
          key +
          " requires compiled SQL. Use a .sql import for " +
          name,
      );
  }
  return statement;
}

export function command(
  statement: Statement,
  fields: Fields,
): Command<Record<string, Value>> {
  const sql = statementText(statement, fields);
  for (const [key, type] of Object.entries(fields))
    if (hasEnum(definition(type)))
      throw new UnsupportedType(
        "Parameter " + key + " cannot be an Enum in an INSERT",
      );
  const sourceHash =
    typeof statement === "string" ? undefined : statement.sourceHash;
  const { params, bind } = parameters(fields);
  return {
    sql,
    params,
    async execute(client, values, abort_signal) {
      abort_signal?.throwIfAborted();
      const query_params = bind(values);
      await client
        .command({
          ...queryId(sourceHash),
          query: sql,
          query_params,
          abort_signal,
          clickhouse_settings: {
            wait_end_of_query: 1,
            async_insert: 0,
            // The table can still queue the rows.
            wait_for_async_insert: 1,
          },
        })
        .catch((cause) => driverError(cause, abort_signal));
    },
  };
}

export function query(
  statement: Statement,
  fields: Fields,
  options: { expected?: Readonly<Fields>; joinUseNulls?: boolean } = {},
): Query<Record<string, Value>, Record<string, unknown>> {
  const sql = statementText(statement, fields);
  const sourceHash =
    typeof statement === "string" ? undefined : statement.sourceHash;
  const { params, bind } = parameters(fields);
  async function* stream(
    client: ClickHouseClient,
    values: Record<string, Value>,
    abort_signal?: AbortSignal,
  ) {
    abort_signal?.throwIfAborted();
    const query_params = bind(values);
    const response = await client
      .exec({
        ...(options.joinUseNulls === undefined
          ? {}
          : {
              clickhouse_settings: {
                join_use_nulls: options.joinUseNulls
                  ? (1 as const)
                  : (0 as const),
              },
            }),
        ...queryId(sourceHash),
        query: sql + "\nFORMAT RowBinaryWithNamesAndTypes",
        query_params,
        abort_signal,
      })
      .catch((cause) => driverError(cause, abort_signal));
    const tag = exceptionTag(response.response_headers);
    try {
      yield* decodeRows(
        responseBytes(
          tag ? withoutException(response.stream, tag) : response.stream,
          abort_signal,
        ),
        options.expected,
      );
    } catch (cause) {
      abort_signal?.throwIfAborted();
      if (isQueryError(cause)) throw cause;
      throw new MalformedResponse("Invalid RowBinary data", { cause });
    }
  }
  return {
    sql,
    params,
    joinUseNulls: options.joinUseNulls,
    sourceHash,
    stream,
    run: (client, values, signal) =>
      Array.fromAsync(stream(client, values, signal)),
  };
}

// Attach a checked contract without changing how imported queries are typed.
export function expectResult<P, R>(
  statement: Query<P, R>,
  expected: Readonly<Record<Extract<keyof R, string>, string>>,
): Query<P, R> {
  return query(
    { compiled: statement.sql, sourceHash: statement.sourceHash },
    { ...statement.params },
    { expected: { ...expected }, joinUseNulls: statement.joinUseNulls },
  ) as Query<P, R>;
}

// Optional live metadata request. The normal execution path never calls this.
export async function describe<P, R>(
  client: ClickHouseClient,
  query: Query<P, R>,
  signal?: AbortSignal,
  samples: Readonly<Fields> = {},
): Promise<Fields> {
  const request = descriptionRequest(query.sql, query.params, samples);
  const response = await client
    .query({
      query: request.query,
      query_params: await request.http(),
      format: "JSONEachRow",
      abort_signal: signal,
      clickhouse_settings: {
        readonly: "2",
        ...(query.joinUseNulls === undefined
          ? {}
          : {
              join_use_nulls: query.joinUseNulls ? (1 as const) : (0 as const),
            }),
      },
    })
    .catch((cause) => driverError(cause, signal));
  const fields = await response.json<unknown>().catch((cause) => {
    if (cause instanceof SyntaxError)
      throw new MalformedResponse("Invalid description", { cause });
    return driverError(cause, signal);
  });
  const entries = fields.map((field) => {
    if (
      !field ||
      typeof field !== "object" ||
      !("name" in field) ||
      typeof field.name !== "string" ||
      !("type" in field) ||
      typeof field.type !== "string"
    )
      throw new MalformedResponse("Invalid column metadata");
    resultType(field.type);
    return [field.name, field.type] as const;
  });
  if (!validNames(entries.map(([name]) => name)))
    throw new MalformedResponse("Invalid result names");
  return Object.fromEntries(entries);
}

/** Optional CLI configuration. Paths resolve relative to clickbox.config.ts. */
export interface ClickBoxConfig {
  readonly benchmarks?: {
    directory?: string;
    iterations?: number;
    warmup?: number;
    failOnRegression?: boolean;
    failOnChange?: boolean;
    thresholds?: {
      duration?: `${number}%`;
      memory?: `${number}%`;
      rowsRead?: `${number}%`;
    };
  };
  /** The local server that `clickbox dev` runs. */
  readonly dev?: {
    /** A ClickHouse release such as "26.3", or an exact version. */
    version?: string;
  };
  readonly migrations?: string;
  readonly journal?: `${string}.${string}`;
}
export const defineConfig = <const A extends ClickBoxConfig>(config: A): A =>
  config;
