import { compileBindings } from "@clickbox/analyzer/query";
import { expect } from "@effect/vitest";
import { Effect } from "effect";
import { AnalysisEngine, Database } from "@clickbox/core";
import { analyze } from "@clickbox/analyzer";
import { command, query } from "clickbox";
import { fields, row } from "./compatibility/types.ts";
import { database, serverTests } from "./server.ts";

serverTests("Native types", (it) => {
  it.effect(
    "checks INSERT metadata and reads back duplicate keys and exact values",
    () =>
      Effect.gen(function* () {
        const { client, db } = yield* database;
        const entries = Object.entries(fields);
        const ddl =
          "CREATE TABLE native_types (" +
          entries.map(([name, type]) => name + " " + type).join(", ") +
          ") ENGINE=Memory";
        yield* Effect.promise(() => client.command({ query: ddl }));
        const sql =
          "INSERT INTO native_types (" +
          Object.keys(fields).join(", ") +
          ") SELECT " +
          entries
            .map(([name, type]) => "{" + name + ":" + type + "}")
            .join(", ");
        const metadata = yield* Effect.flatMap(Database, (target) =>
          analyze(sql).pipe(Effect.provideService(AnalysisEngine, target)),
        ).pipe(Effect.provide(db));
        const insert = command(
          compileBindings(sql, metadata.params),
          metadata.params,
        );
        const select = query("SELECT * FROM native_types ORDER BY active", {});
        const other = {
          ...row,
          active: false,
          label: null,
          ids: [],
          counts: [],
          pair: ["a'\n\\b", 0n],
        };
        yield* Effect.promise(async () => {
          await insert.execute(client, row);
          await insert.execute(client, other);
          expect(await select.run(client, {})).toEqual([other, row]);
        });
      }),
  );
  it.effect("reads nested exact decimals and non-UTC instants", () =>
    Effect.gen(function* () {
      const { client } = yield* database;
      const select = query(
        `SELECT
      CAST([('550e8400-e29b-41d4-a716-446655440000', [NULL, '1.20'], map('a','b'))], 'Array(Tuple(id UUID, amounts Array(Nullable(Decimal(18,2))), metadata Map(String, String)))') AS nested,
      toDateTime(0, 'America/New_York') AS stamp,
      CAST('1234567890123456789012345678901234567890.0123', 'Decimal(76,4)') AS amount,
      CAST([[1],[]], 'Array(Array(Int32))') AS grid,
      CAST(( 'a', '1.02'), 'Tuple(String, Decimal(18,2))') AS pair,
      CAST(map(1,['ok']), 'Map(UInt64, Array(String))') AS labels`,
        {},
      );
      expect(yield* Effect.promise(() => select.run(client, {}))).toEqual([
        {
          nested: [
            { id: row.uid, amounts: [null, "1.20"], metadata: [["a", "b"]] },
          ],
          stamp: "1970-01-01T00:00:00Z",
          amount: "1234567890123456789012345678901234567890.0123",
          grid: [[1], []],
          pair: ["a", "1.02"],
          labels: [[1n, ["ok"]]],
        },
      ]);
    }),
  );
});
