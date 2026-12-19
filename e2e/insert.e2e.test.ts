import { createClient } from "@clickhouse/client";
import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { insert, query } from "clickbox";
import { database, serverTests } from "./server.ts";
import { ClickHouse } from "@clickbox/effect";

serverTests("Bulk INSERT", (it) => {
  it.effect(
    "rejects a stale same-width type before writing and refreshes on the next call",
    () =>
      Effect.gen(function* () {
        const { client } = yield* database;
        const batch = insert("target", ["id"]);
        const sql = (query: string) => client.command({ query });
        yield* Effect.promise(async () => {
          await sql(
            "CREATE TABLE target (id UInt64, label String DEFAULT 'generated', derived UInt64 MATERIALIZED 1) ENGINE=Memory",
          );
          await batch.insert(client, [{ id: 1n }, { id: 2n }]);
          expect(
            await query("SELECT id,label FROM target ORDER BY id", {}).run(
              client,
              {},
            ),
          ).toEqual([
            { id: 1n, label: "generated" },
            { id: 2n, label: "generated" },
          ]);
          await expect(
            insert("target", ["derived"]).insert(client, [{ derived: 2n }]),
          ).rejects.toMatchObject({ _tag: "UnsupportedType" });
          await sql("DROP TABLE target");
          await sql("CREATE TABLE target (id Float64) ENGINE=Memory");
          await expect(
            batch.insert(client, [{ id: 42n }]),
          ).rejects.toMatchObject({ _tag: "DatabaseRejected" });
          expect(
            await query("SELECT * FROM target", {}).run(client, {}),
          ).toEqual([]);
          await batch.insert(client, [{ id: 42 }]);
          expect(
            await query("SELECT * FROM target", {}).run(client, {}),
          ).toEqual([{ id: 42 }]);
        });
      }),
  );
  it.effect(
    "prepares with compact DESCRIBE and subcolumns enabled on the client",
    () =>
      Effect.gen(function* () {
        const { url, client } = yield* database;
        const borrowed = yield* Effect.acquireRelease(
          Effect.sync(() =>
            createClient({
              url,
              clickhouse_settings: {
                describe_compact_output: 1,
                describe_include_subcolumns: 1,
              },
            }),
          ),
          (c) => Effect.promise(() => c.close()),
        );
        yield* Effect.promise(async () => {
          await client.command({
            query:
              "CREATE TABLE settings_test (id UInt64, copy UInt64 ALIAS id) ENGINE=Memory",
          });
          await insert("settings_test", ["id"]).insert(borrowed, [{ id: 1n }]);
          await expect(
            insert("settings_test", ["copy"]).insert(borrowed, [{ copy: 1n }]),
          ).rejects.toMatchObject({ _tag: "UnsupportedType" });
        });
      }),
  );
  it.effect(
    "preserves exact signed values, Decimal256, repeated numeric keys and escaped text",
    () =>
      Effect.gen(function* () {
        const { client } = yield* database;
        yield* Effect.promise(() =>
          client.command({
            query:
              "CREATE TABLE target (id Int64, values_map Map(UInt64, Array(Decimal(76, 3))), text String, stamp DateTime64(0)) ENGINE=Memory",
          }),
        );
        const batch = insert("target", ["text", "values_map", "stamp", "id"]);
        const row = {
          id: -(2n ** 63n),
          values_map: [
            [1n, ["-" + "9".repeat(73) + ".001"]],
            [1n, []],
          ],
          text: "'\\\n\0🪿); DROP TABLE target; --",
          stamp: "1969-12-31T23:59:59Z",
        } as const;
        yield* Effect.gen(function* () {
          const db = yield* ClickHouse;
          const failure = yield* Effect.flip(
            db.insert(batch, [row, { ...row, id: 2n ** 63n }]),
          );
          expect(failure._tag).toBe("InvalidParameter");
          yield* db.insert(batch, [row]);
        }).pipe(Effect.provide(ClickHouse.layer(client)));
        expect(
          yield* Effect.promise(() =>
            query("SELECT * FROM target", {}).run(client, {}),
          ),
        ).toEqual([row]);
      }),
  );
});
