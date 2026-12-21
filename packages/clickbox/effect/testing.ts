import { Context, Effect, Layer, type Scope } from "effect";
import { ClickHouse } from "clickbox/effect";
import {
  createTestServer,
  type ServerOptions,
  type DatabaseOptions,
  type Sql,
  type TestDatabase as PromiseDatabase,
} from "clickbox/testing";
export { assertEquivalent, compareResults } from "clickbox/testing";

export class TestError extends Error {
  readonly _tag = "TestError";
  constructor(cause: unknown) {
    super(String(cause), { cause });
  }
}
const attempt = <T>(run: (signal: AbortSignal) => Promise<T>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new TestError(cause) });
const acquire = <T extends { close(): Promise<void> }>(
  open: () => Promise<T>,
) =>
  Effect.acquireRelease(attempt(open), (resource) =>
    Effect.promise(resource.close),
  );

export type TestDatabase = typeof ClickHouse.Service & {
  readonly url: string;
  readonly name: string;
  readonly client: PromiseDatabase["client"];
  readonly layer: Layer.Layer<ClickHouse>;
  seed(statements: readonly Sql[]): Effect.Effect<void, TestError>;
  migrate(through?: string): Effect.Effect<void, TestError>;
  backfill(job: string): Effect.Effect<void, TestError>;
};

const make = (settings?: ServerOptions) =>
  Effect.gen(function* () {
    const server = yield* acquire(() => createTestServer(settings));
    return {
      database: (
        options?: DatabaseOptions,
      ): Effect.Effect<TestDatabase, TestError, Scope.Scope> =>
        Effect.gen(function* () {
          const db = yield* acquire(() => server.database(options));
          const layer = ClickHouse.layer(db.client);
          const operations = yield* ClickHouse.pipe(Effect.provide(layer));
          return {
            ...operations,
            name: db.name,
            url: db.url,
            client: db.client,
            layer,
            seed: (statements: readonly Sql[]) =>
              attempt((signal) => db.seed(statements, signal)),
            migrate: (through?: string) =>
              attempt((signal) => db.migrate(through, signal)),
            backfill: (job: string) =>
              attempt((signal) => db.backfill(job, signal)),
          };
        }),
    };
  });

export class TestServer extends Context.Service<
  TestServer,
  Effect.Success<ReturnType<typeof make>>
>()("clickbox/testing/TestServer") {
  static layer(options?: ServerOptions) {
    return Layer.effect(TestServer, make(options));
  }
}
