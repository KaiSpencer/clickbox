import { Context, Effect, Layer, Schema, Stream } from "effect";
import {
  describe,
  isQueryError,
  type QueryError,
  type Command,
  type Query,
} from "clickbox";

import { definition, type Fields } from "clickbox/sql";
type Client = Parameters<Query<unknown, unknown>["run"]>[0];
export type { QueryError } from "clickbox";
// The runtime errors already carry literal tags for Effect.catchTag.
function failure(cause: unknown): QueryError {
  if (isQueryError(cause)) return cause;
  throw cause;
}
function struct<A>(fields: Fields) {
  const entries = Object.entries(fields).map(([name, type]) => {
    const scalar = definition(type);
    const schema =
      scalar.ts === "string"
        ? Schema.String
        : scalar.ts === "bigint"
          ? Schema.BigInt
          : Schema.Number;
    return [name, schema.check(Schema.makeFilter(scalar.accepts))];
  });
  // The mapper supplies the static contract. A different deployment schema
  // can still drift, exactly as for query.run.
  return Schema.Struct(
    Object.fromEntries(entries) as { [K in keyof A]: Schema.Schema<A[K]> },
  );
}
function borrow(client: Client) {
  return {
    execute: <P>(command: Command<P>, params: NoInfer<P>) =>
      Effect.tryPromise({
        try: (signal) => command.execute(client, params, signal),
        catch: failure,
      }),
    describe: <P, R>(query: Query<P, R>) =>
      Effect.tryPromise({
        try: (signal) => describe(client, query, signal),
        catch: failure,
      }).pipe(
        Effect.map((fields) => ({
          Row: struct<R>(fields),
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
