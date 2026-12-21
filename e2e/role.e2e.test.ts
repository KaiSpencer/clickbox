import { Effect } from "effect";
import { expect } from "@effect/vitest";
import type { ClickHouseClient } from "@clickhouse/client";
import {
  baseUrl,
  connect,
  createUsers,
  database,
  role,
  serverTests,
} from "./server.ts";

const rows = (client: ClickHouseClient, query: string) =>
  Effect.tryPromise(async () => {
    const result = await client.query({ query, format: "JSONEachRow" });
    return result.json<Record<string, unknown>>();
  });

serverTests("Test users", (it) => {
  it.effect.skipIf(!createUsers)(
    "a SELECT-only user reads the test database and cannot write",
    () =>
      Effect.gen(function* () {
        const { client, url, name } = yield* database;
        yield* Effect.promise(() =>
          client.command({
            query: "CREATE TABLE t (id UInt32) ENGINE=Memory",
          }),
        );
        yield* Effect.promise(() =>
          client.command({ query: "INSERT INTO t VALUES (1)" }),
        );
        const reader = yield* role(url, ["SELECT ON " + name + ".*"]);
        expect(reader.name).toMatch(/^cb_u_\d{14}_[0-9a-f]{20}$/);
        const restricted = yield* connect(reader.url);
        expect(yield* rows(restricted, "SELECT id FROM t")).toEqual([
          { id: 1 },
        ]);
        const denied = yield* Effect.flip(
          Effect.tryPromise(() =>
            restricted.command({ query: "INSERT INTO t VALUES (2)" }),
          ),
        );
        expect(denied.cause).toMatchObject({ code: "497" });
        expect(yield* rows(client, "SELECT id FROM t")).toEqual([{ id: 1 }]);
      }),
  );

  it.effect.skipIf(!createUsers)(
    "a user without a grant cannot see another database's tables",
    () =>
      Effect.gen(function* () {
        const own = yield* database;
        const other = yield* database;
        yield* Effect.promise(() =>
          other.client.command({
            query: "CREATE TABLE hidden (id UInt32) ENGINE=Memory",
          }),
        );
        const user = yield* role(own.url, ["SELECT ON " + own.name + ".*"]);
        const restricted = yield* connect(user.url);
        const tables = (client: ClickHouseClient) =>
          rows(
            client,
            "SELECT name FROM system.tables WHERE database='" +
              other.name +
              "'",
          );
        expect(yield* tables(other.client)).toEqual([{ name: "hidden" }]);
        expect(yield* tables(restricted)).toEqual([]);
      }),
  );

  it.effect.skipIf(!createUsers)("drops the user when the scope closes", () =>
    Effect.gen(function* () {
      const { url } = yield* database;
      const admin = yield* connect(baseUrl());
      const exists = (name: string) =>
        rows(
          admin,
          "SELECT toUInt32(count()) AS n FROM system.users WHERE name='" +
            name +
            "'",
        );
      const name = yield* Effect.scoped(
        Effect.gen(function* () {
          const user = yield* role(url, []);
          expect(yield* exists(user.name)).toEqual([{ n: 1 }]);
          return user.name;
        }),
      );
      expect(yield* exists(name)).toEqual([{ n: 0 }]);
    }),
  );
});
