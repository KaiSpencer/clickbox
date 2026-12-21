import { createClient } from "@clickhouse/client";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Insert, Query } from "clickbox";
import { startContainer } from "./docker.ts";
import { project } from "./managed.ts";
export * from "./results.ts";

export type Sql = string | URL;
export type DatabaseOptions = {
  /** One native statement per string or file URL, before managed migrations. */
  external?: readonly Sql[];
} & (
  | { schema: readonly Sql[]; migrations?: never; through?: never }
  | { schema?: never; migrations?: string; through?: string }
);
export type TestServer = Awaited<ReturnType<typeof createTestServer>>;
export type TestDatabase = Awaited<ReturnType<TestServer["database"]>>;

function lifetime(stack: AsyncDisposableStack) {
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= stack.disposeAsync());
  return { close, [Symbol.asyncDispose]: close };
}

/** Owns one disposable local ClickHouse instance. Never uses CLICKBOX_URL. */
export async function createTestServer() {
  await using setup = new AsyncDisposableStack();
  const container = await startContainer();
  setup.defer(container.close);
  const connection = { url: container.url, password: container.password };
  const admin = createClient(connection);
  setup.defer(() => admin.close());
  const databases = new Set<() => Promise<void>>();
  setup.defer(async () => {
    await using remaining = new AsyncDisposableStack();
    for (const close of databases) remaining.defer(close);
  });
  const owner = setup.move();
  return {
    ...lifetime(owner),
    async database(options: DatabaseOptions = {}) {
      if (owner.disposed) throw Error("Test server closed");
      await using cleanup = new AsyncDisposableStack();
      const name = "cb_" + randomUUID().replaceAll("-", "");
      async function create(database: string) {
        await admin.command({ query: "CREATE DATABASE " + database });
        cleanup.defer(async () => {
          await admin.command({
            query: "DROP DATABASE IF EXISTS " + database + " SYNC",
          });
        });
      }
      await create(name);
      const client = createClient({
        ...connection,
        database: name,
        clickhouse_settings: { async_insert: 0, wait_end_of_query: 1 },
      });
      cleanup.defer(() => client.close());
      async function seed(statements: readonly Sql[], signal?: AbortSignal) {
        for (const source of statements) {
          const query =
            typeof source === "string"
              ? source
              : await readFile(source, { encoding: "utf8", signal });
          try {
            await client.command({ query, abort_signal: signal });
          } catch (cause) {
            throw Error(
              "Failed to execute " +
                (typeof source === "string" ? "fixture" : source.href) +
                ": " +
                String(cause),
              { cause },
            );
          }
        }
      }
      await seed(options.external ?? []);
      let managed: Awaited<ReturnType<typeof project>> | undefined;
      if (options.schema) await seed(options.schema);
      else {
        const journal = name + "_journal";
        await create(journal);
        const target = new URL("/" + name, connection.url);
        target.username = "default";
        target.password = connection.password;
        managed = await project(
          options.migrations ?? "migrations",
          target.href,
          journal,
        );
        cleanup.defer(managed.close);
        await managed.migrate(options.through);
      }
      function history() {
        if (!managed)
          throw Error(
            "Standalone schemas have no managed migrations or backfills",
          );
        return managed;
      }
      if (owner.disposed) throw Error("Test server closed");
      cleanup.defer(() => {
        databases.delete(resource.close);
      });
      const resource = lifetime(cleanup.move());
      databases.add(resource.close);
      return {
        ...resource,
        name,
        client,
        seed,
        async migrate(through?: string, signal?: AbortSignal) {
          await history().migrate(through, signal);
        },
        async backfill(job: string, signal?: AbortSignal) {
          await history().backfill(job, signal);
        },
        query<P, R>(
          statement: Query<P, R>,
          params: NoInfer<P>,
          signal?: AbortSignal,
        ) {
          return statement.run(client, params, signal);
        },
        insert<R>(
          statement: Insert<R>,
          rows: readonly NoInfer<R>[],
          signal?: AbortSignal,
        ) {
          return statement.insert(client, rows, signal);
        },
      };
    },
  };
}
