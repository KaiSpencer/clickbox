import { Context, Effect, Layer, Schema, type Scope, Stream } from "effect";
import {
  BatchFailed,
  FlushFailed,
  InvalidParameter,
  WriterClosed,
  describe,
  isQueryError,
  type QueryError,
  type Command,
  type Insert,
  type InsertOptions,
  type Query,
  type WriterOptions as PromiseWriterOptions,
} from "clickbox";

import {
  resultDefinition,
  definition,
  type Definition,
  type Fields,
} from "clickbox/sql";
type Client = Parameters<Query<unknown, unknown>["run"]>[0];
export type {
  BatchFailed,
  FlushFailed,
  QueryError,
  WriterClosed,
} from "clickbox";
// The runtime errors already carry literal tags for Effect.catchTag.
function failure(cause: unknown): QueryError {
  if (isQueryError(cause)) return cause;
  throw cause;
}
export interface WriterOptions<R, RX = never> extends Omit<
  PromiseWriterOptions<R>,
  "onBatchFailed"
> {
  /**
   * Runs once for every batch that fails, in a scope of its own. The writer
   * never sends the batch again.
   * Do not run the writer's own effects here. They can be waiting for it.
   */
  readonly onBatchFailed: (
    failure: BatchFailed<R>,
  ) => Effect.Effect<unknown, never, RX>;
}
export interface Writer<R> {
  /**
   * Succeeds once the rows are checked and buffered. They are not in
   * ClickHouse yet.
   */
  readonly add: (
    rows: R | readonly R[],
  ) => Effect.Effect<void, QueryError | WriterClosed>;
  /** Succeeds once ClickHouse has confirmed the batch that holds the rows. */
  readonly write: (
    rows: R | readonly R[],
  ) => Effect.Effect<void, QueryError | WriterClosed | BatchFailed<R>>;
  /** Sends what is buffered and waits for every call made so far. */
  readonly flush: Effect.Effect<void, FlushFailed<R>>;
  /**
   * Refuses new rows, then flushes. The scope does this too. Interrupting it
   * gives up on unsent rows and cancels the requests that are running.
   */
  readonly close: Effect.Effect<void, FlushFailed<R>>;
}
function openWriter<R, RX>(
  client: Client,
  statement: Insert<R>,
  options: WriterOptions<R, RX>,
): Effect.Effect<
  Writer<R>,
  InvalidParameter,
  Exclude<RX, Scope.Scope> | Scope.Scope
> {
  const attempt = <E>(run: (signal: AbortSignal) => Promise<void>) =>
    Effect.tryPromise({
      try: run,
      catch: (cause) => {
        if (
          cause instanceof BatchFailed ||
          cause instanceof FlushFailed ||
          cause instanceof WriterClosed
        )
          return cause as E;
        return failure(cause) as E;
      },
    });
  const open = Effect.gen(function* () {
    const run = Effect.runPromiseWith(
      yield* Effect.context<Exclude<RX, Scope.Scope>>(),
    );
    return yield* Effect.try({
      try: () => {
        if (typeof options?.onBatchFailed !== "function")
          throw new InvalidParameter("Expected an onBatchFailed function");
        return statement.writer(client, {
          ...options,
          // A scope of its own keeps what the handler acquires open until it is
          // done. The writer's scope can close while it runs.
          onBatchFailed: (batch) =>
            run(Effect.scoped(Effect.asVoid(options.onBatchFailed(batch)))),
        });
      },
      catch: (cause) => {
        if (cause instanceof InvalidParameter) return cause;
        throw cause;
      },
    });
  });
  return Effect.acquireRelease(open, (writer) =>
    // onBatchFailed has these failures. An interrupted close() leaves callbacks
    // running, and flush() waits for them, so that they never outlive the
    // services they use.
    Effect.promise(() =>
      writer
        .close()
        .catch(() => {})
        .then(() => writer.flush())
        .catch(() => {}),
    ),
  ).pipe(
    Effect.map((writer) => ({
      add: (rows) => attempt((signal) => writer.add(rows, signal)),
      write: (rows) => attempt((signal) => writer.write(rows, signal)),
      flush: attempt((signal) => writer.flush(signal)),
      close: attempt((signal) => {
        // Calls that wait for space fail with this reason, so give it a tag.
        const controller = new AbortController();
        signal.addEventListener("abort", () =>
          controller.abort(
            new WriterClosed("The writer closed before sending these rows"),
          ),
        );
        return writer.close(controller.signal);
      }),
    })),
  );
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
    /** A batching writer that sends its remaining rows when the scope closes. */
    writer: <R, RX = never>(
      statement: Insert<R>,
      options: WriterOptions<NoInfer<R>, RX>,
    ) => openWriter(client, statement, options),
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
