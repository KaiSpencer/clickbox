import { command, insert, query } from "clickbox";
import { Effect } from "effect";
import { expect } from "@effect/vitest";
import {
  baseUrl,
  connect,
  createUsers,
  database,
  role,
  serverTests,
} from "./server.ts";

serverTests("Query IDs", (it) => {
  it.effect.skipIf(!createUsers)(
    "finds a file's concurrent queries in the log, for users who cannot change settings",
    () =>
      Effect.gen(function* () {
        const { client, url } = yield* database;
        const admin = yield* connect(baseUrl());
        const name = new URL(url).pathname.slice(1);
        const reader = yield* role(url, ["SELECT ON " + name + ".*"]);
        const limited = yield* connect(reader.url);
        // Unique, because every run on this server shares its query log.
        const file = (compiled: string) => ({
          compiled,
          sourceHash: crypto.randomUUID().replaceAll("-", "").slice(0, 16),
        });
        const read = file(
          "SELECT id, sleep(0.2) AS s FROM t WHERE id={id:UInt64}",
        );
        const write = file("INSERT INTO t (id) SELECT {id:UInt64}");
        const bulk = file(
          "INSERT INTO t (id) FORMAT RowBinaryWithNamesAndTypes",
        );
        const queued = file(bulk.compiled);
        yield* Effect.promise(async () => {
          await admin.command({
            query: `ALTER USER ${reader.name} SETTINGS readonly=1`,
          });
          await client.command({
            query: "CREATE TABLE t (id UInt64) ENGINE=MergeTree ORDER BY id",
          });
          await command(write, { id: "UInt64" }).execute(client, { id: 1n });
          await insert("t", ["id"], bulk).insert(client, [{ id: 2n }]);
          const grouped = insert("t", ["id"], queued);
          await Promise.all(
            [3n, 4n].map((id) =>
              grouped.insert(client, [{ id }], { asyncInsert: true }),
            ),
          );
          // SQL imports always send joinUseNulls. ClickHouse rejects the ID of
          // a running query, so concurrent calls need different ones.
          const q = query(read, { id: "UInt64" }, { joinUseNulls: false });
          const results = await Promise.all(
            Array.from({ length: 5 }, () => q.run(limited, { id: 1n })),
          );
          expect(results).toEqual(Array(5).fill([{ id: 1n, s: 0 }]));
          await admin.command({ query: "SYSTEM FLUSH LOGS query_log" });
          for (const [{ sourceHash }, user, count] of [
            [read, reader.name, 5],
            [write, undefined, 1],
            [bulk, undefined, 1],
            [queued, undefined, 2],
          ] as const) {
            const log = await admin.query({
              query: `SELECT toUInt32(uniqExact(query_id)) AS n, any(user) AS user
                FROM system.query_log
                WHERE event_date >= today() - 1 AND type = 'QueryFinish'
                  AND startsWith(query_id, {tag:String})`,
              query_params: { tag: "clickbox-" + sourceHash + "-" },
              format: "JSONEachRow",
            });
            const [row] = await log.json<{ n: number; user: string }>();
            expect(row?.n).toBe(count);
            if (user) expect(row?.user).toBe(user);
          }
        });
      }),
  );
});
