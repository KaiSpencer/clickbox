import { Context, Effect, Layer, Data, Stream } from "effect";
import type { Query } from "clickbox";

type Client = Parameters<Query<unknown, unknown>["run"]>[0];
export class QueryError extends Data.TaggedError("QueryError")<{
  cause: unknown;
}> {}
function borrow(client: Client) {
  return {
    stream: <P, R>(query: Query<P, R>, params: NoInfer<P>) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const controller = new AbortController();
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => controller.abort()),
          );
          return Stream.fromAsyncIterable(
            query.stream(client, params, controller.signal),
            (cause) => new QueryError({ cause }),
          );
        }),
      ),
    query: <P, R>(query: Query<P, R>, params: NoInfer<P>) =>
      Effect.tryPromise({
        try: (signal) => query.run(client, params, signal),
        catch: (cause) => new QueryError({ cause }),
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
