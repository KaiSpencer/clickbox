import { Context, Effect, Layer, Schema, Stream } from "effect";
import {
  describe,
  isQueryError,
  type QueryError,
  type Command,
  type Insert,
  type InsertOptions,
  type Query,
} from "clickbox";

import {
  resultDefinition,
  definition,
  type Definition,
  type Fields,
} from "clickbox/sql";
type Client = Parameters<Query<unknown, unknown>["run"]>[0];
export type { QueryError } from "clickbox";
// The runtime errors already carry literal tags for Effect.catchTag.
function failure(cause: unknown): QueryError {
  if (isQueryError(cause)) return cause;
  throw cause;
}
function schemaFor(type: Definition, output: boolean): Schema.Schema<unknown> {
  const children = type.children.map((child) => schemaFor(child, output));
  const first = children[0]!;
  switch (type.kind) {
    case "FixedString":
      return Schema.Uint8Array.check(
        Schema.makeFilter((v) => v.byteLength === type.precision),
      );
    case "Point":
      return Schema.Tuple([Schema.Number, Schema.Number]);
    case "JSON":
    case "Dynamic":
    case "Opaque":
      return Schema.Unknown;
    case "Enum":
      return output ? Schema.String : Schema.Literals(type.names);
    case "Nullable":
      return Schema.NullOr(first);
    case "LowCardinality":
      return first;
    case "Array":
      return Schema.Array(first);
    case "Map":
      return Schema.Array(Schema.Tuple([first, children[1]!]));
    case "Tuple":
      return type.names.length
        ? Schema.StructWithRest(
            Schema.Struct(
              Object.fromEntries(
                type.names.map((name, i) => [name, children[i]!]),
              ),
            ),
            [Schema.Record(Schema.String, Schema.Unknown)],
          ).check(
            Schema.makeFilter(
              (value) =>
                Object.keys(value).length === type.names.length &&
                type.names.every((name) => Object.hasOwn(value, name)),
            ),
          )
        : Schema.Tuple(children);
  }
  // Binary results can include NaN and infinities, e.g. avg over no rows.
  if (output && (type.kind === "Float32" || type.kind === "Float64"))
    return Schema.Number;
  const base =
    type.ts === "boolean"
      ? Schema.Boolean
      : type.ts === "string"
        ? Schema.String
        : type.ts === "bigint"
          ? Schema.BigInt
          : Schema.Number;
  return (base as Schema.Schema<unknown>).check(
    Schema.makeFilter((value) => {
      if (output && type.acceptsResult) return type.acceptsResult(value);
      if (!type.accepts(value)) return false;
      if (output && type.kind === "UUID")
        return String(value) === String(value).toLowerCase();
      if (output && type.kind === "Decimal") {
        const text = String(value);
        return (
          /^-?(0|[1-9]\d*)(\.\d+)?$/.test(text) &&
          (text.split(".")[1]?.length ?? 0) === type.scale &&
          !/^-0(\.0+)?$/.test(text)
        );
      }
      return true;
    }),
  );
}
function struct<A>(fields: Fields, output = false) {
  const entries = Object.entries(fields).map(([name, type]) => [
    name,
    schemaFor(output ? resultDefinition(type) : definition(type), output),
  ]);
  // The mapper supplies the static contract. A different deployment schema
  // can still drift, exactly as for query.run.
  return Schema.Struct(
    Object.fromEntries(entries) as { [K in keyof A]: Schema.Schema<A[K]> },
  );
}
function borrow(client: Client) {
  return {
    insert: <R>(
      statement: Insert<R>,
      rows: readonly NoInfer<R>[],
      options?: Omit<InsertOptions, "signal">,
    ) =>
      Effect.tryPromise({
        try: (signal) => statement.insert(client, rows, { ...options, signal }),
        catch: failure,
      }),
    execute: <P>(command: Command<P>, params: NoInfer<P>) =>
      Effect.tryPromise({
        try: (signal) => command.execute(client, params, signal),
        catch: failure,
      }),
    describe: <P, R>(query: Query<P, R>, samples?: Readonly<Fields>) =>
      Effect.tryPromise({
        try: (signal) => describe(client, query, signal, samples),
        catch: failure,
      }).pipe(
        Effect.map((fields) => ({
          Row: struct<R>(fields, true),
          Params: struct<P>(query.params),
        })),
      ),
    stream: <P, R>(query: Query<P, R>, params: NoInfer<P>) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const controller = new AbortController();
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => controller.abort()),
          );
          return Stream.fromAsyncIterable(
            query.stream(client, params, controller.signal),
            failure,
          );
        }),
      ),
    query: <P, R>(query: Query<P, R>, params: NoInfer<P>) =>
      Effect.tryPromise({
        try: (signal) => query.run(client, params, signal),
        catch: failure,
      }),
  };
}
export class ClickHouse extends Context.Service<
  ClickHouse,
  ReturnType<typeof borrow>
>()("@clickbox/ClickHouse") {
  static layer(client: Client) {
    return Layer.succeed(ClickHouse)(borrow(client));
  }
}
