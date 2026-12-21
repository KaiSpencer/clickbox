import { expect } from "@effect/vitest";
import { Effect } from "effect";
import { AnalysisEngine, Database } from "@clickbox/core";
import { analyze } from "@clickbox/analyzer";
import { command, insert, query, expectResult } from "clickbox";
import { database, serverTests } from "./server.ts";

const target = "INSERT INTO sink (id,name) ";
const bulk = "FORMAT RowBinaryWithNamesAndTypes";
const writes = [
  {
    name: "single",
    sql: target + "SELECT {id:UInt64},{name:String}",
    kind: "command",
  },
  { name: "batch", sql: target + bulk, kind: "insert" },
  { name: "default", sql: "INSERT INTO sink (id) " + bulk, kind: "insert" },
  { name: "copy", sql: target + "SELECT id,name FROM events" },
  { name: "values", sql: target + "VALUES ({id:UInt64},{name:String})" },
  { name: "json", sql: target + "FORMAT JSONEachRow" },
];
serverTests("native write and drift probes", (it) => {
  for (const { name, sql, kind } of writes)
    it.effect("ingestion / " + (kind ? "" : "known gap / ") + name, () =>
      Effect.gen(function* () {
        const { client, db } = yield* database;
        const { rows } = yield* Database.pipe(Effect.provide(db));
        const input = { id: 7n, name };
        const expected = [
          { id: "7", name: name === "default" ? "anon" : name },
        ];
        const read = async () =>
          (
            await client.query({
              query: "SELECT * FROM sink",
              format: "JSONEachRow",
              clickhouse_settings: {
                output_format_json_quote_64bit_integers: 1,
              },
            })
          ).json();
        yield* Effect.promise(async () => {
          await client.command({
            query:
              "CREATE TABLE sink (id UInt64,name String DEFAULT 'anon') ENGINE=Memory",
          });
          if (name === "copy")
            await client.command({
              query:
                "CREATE TABLE events ENGINE=Memory AS SELECT toUInt64(7) AS id,'copy' AS name",
            });
          if (name === "json" || kind === "insert")
            await client.insert({
              table: "sink",
              format: "JSONEachRow",
              values: name === "default" ? [{ id: 7 }] : [{ id: 7, name }],
            });
          else await client.command({ query: sql, query_params: input });
          expect(await read()).toEqual(expected);
          await client.command({ query: "TRUNCATE TABLE sink" });
        });
        const result = yield* Effect.result(
          analyze(sql).pipe(Effect.provideService(AnalysisEngine, { rows })),
        );
        if (!kind) {
          expect(result._tag).toBe("Failure");
          if (result._tag === "Failure")
            expect(result.failure._tag).toBe(
              name === "values" ? "SqlSyntaxError" : "InvalidQuery",
            );
          return;
        }
        if (result._tag === "Failure") throw result.failure;
        const info = result.success;
        expect(info.kind).toBe(kind);
        yield* Effect.promise(async () => {
          if (kind === "command")
            await command(sql, info.params).execute(client, input);
          else
            await insert("sink", Object.keys(info.row)).insert(
              client,
              name === "default" ? [{ id: 7n }] : [input],
            );
          expect(await read()).toEqual(expected);
        });
      }),
    );
  for (const [name, sql, error] of [
    ["bad cast", "SELECT toUInt64(name) AS n FROM events", /Cannot parse/],
    [
      "duplicate alias",
      "SELECT id AS x,name AS x FROM events",
      /Multiple expressions/,
    ],
  ] as const)
    it.effect(name, () =>
      Effect.gen(function* () {
        const { client } = yield* database;
        yield* Effect.promise(async () => {
          await client.command({
            query:
              "CREATE TABLE events ENGINE=Memory AS SELECT 1 AS id,'abc' AS name",
          });
          await expect(
            client.query({ query: sql, format: "JSON" }).then((r) => r.json()),
          ).rejects.toThrow(error);
          const q = query(sql, {});
          for (const read of [
            () => q.run(client, {}),
            () => Array.fromAsync(q.stream(client, {})),
          ])
            await expect(read()).rejects.toMatchObject({
              _tag: "DatabaseRejected",
            });
        });
      }),
    );
  it.effect(
    "detects changed width and nullability before yielding, streams 100001 IDs and reuses the client after break",
    () =>
      Effect.gen(function* () {
        const { client } = yield* database;
        yield* Effect.promise(async () => {
          const run = (query: string) => client.command({ query });
          await run(
            "CREATE TABLE events (id UInt64,name String) ENGINE=Memory",
          );
          const q = query("SELECT id,name FROM events ORDER BY id", {});
          const checked = expectResult(q, { id: "UInt64", name: "String" });
          expect(await checked.run(client, {})).toEqual([]);
          await run("DROP TABLE events SYNC");
          await run(
            "CREATE TABLE events (id UInt32,name Nullable(String)) ENGINE=Memory",
          );
          await expect(checked.run(client, {})).rejects.toMatchObject({
            _tag: "MalformedResponse",
            message: expect.stringContaining(
              "id is UInt32, expected UInt64; name is Nullable(String), expected String",
            ),
          });
          await run("INSERT INTO events VALUES (1,NULL)");
          await expect(
            checked.stream(client, {})[Symbol.asyncIterator]().next(),
          ).rejects.toMatchObject({ _tag: "MalformedResponse" });
          expect(await q.run(client, {})).toStrictEqual([
            { id: 1, name: null },
          ]);
          await run(
            "INSERT INTO events SELECT number+2,'x' FROM numbers(100000)",
          );
          let count = 0;
          for await (const row of q.stream(client, {}))
            if (row.id !== ++count) throw Error("Out of order at " + count);
          expect(count).toBe(100001);
          for await (const row of q.stream(client, {})) {
            expect(row.id).toBe(1);
            break;
          }
          expect(
            await query("SELECT count() AS n FROM events", {}).run(client, {}),
          ).toEqual([{ n: 100001n }]);
        });
      }),
  );
});
