import { expect } from "vitest";
import { Effect, Layer } from "effect";
import { Database } from "@clickbox/core";
import { keyUse } from "@clickbox/analyzer/performance";
import { ddl, plans } from "../packages/analyzer/test/key-cases.ts";
import { database, testServer } from "./server.ts";
import { layer } from "@effect/vitest";

// The editor judges filters with embedded chDB. This checks that a server
// reaches the same verdicts, on every version the suite runs against.
layer(testServer)((it) => {
  it.effect("the server agrees which filters use a key", () =>
    Effect.gen(function* () {
      const db = yield* Database;
      for (const sql of ddl) yield* db.command(sql);
      for (const [table, column, value] of [
        ["logs", "name", "''"],
        ["names", "name", "''"],
        ["totals", "id", "1"],
        ["signed", "sign", "1"],
        ["expiring", "at", "now()"],
        ["prefixed", "id", "1"],
      ])
        yield* db.command(
          `INSERT INTO ${table} (${column}) SETTINGS optimize_on_insert = 0 VALUES (${value})`,
        );
      const differences: string[] = [];
      for (const [expected, cases] of Object.entries(plans))
        for (const [from, params = {}] of cases) {
          const [row] = yield* db.rows(
            "EXPLAIN json = 1, indexes = 1, actions = 1 SELECT * FROM " + from,
            {},
            // The HTTP client binds arrays itself. chDB takes their text.
            () =>
              Promise.resolve({
                ...params,
                ...(params.names ? { names: ["x"] } : {}),
              }),
          );
          const plan: unknown = JSON.parse(
            (row as { explain: string }).explain,
          );
          const [actual] = keyUse(plan).values();
          if (actual !== expected)
            differences.push(
              from +
                ": " +
                actual +
                " " +
                (JSON.stringify(plan).match(/"Indexes":\[.*?\]/g) ?? []).join(),
            );
        }
      expect(differences).toEqual([]);
    }).pipe(
      Effect.provide(Layer.unwrap(Effect.map(database, ({ db }) => db))),
      Effect.scoped,
    ),
  );
});
