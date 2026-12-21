import { expect, layer } from "@effect/vitest";
import { it } from "vitest";
import { Deferred, Effect, Fiber } from "effect";
import { join } from "node:path";
import { insert, query } from "clickbox";
import { ClickHouse } from "clickbox/effect";
import {
  createTestServer,
  assertEquivalent,
  compareResults,
} from "clickbox/testing";
import { TestServer } from "clickbox/testing/effect";
import range from "../compatibility.json" with { type: "json" };
import { testServer } from "./server.ts";

const migrations = join(import.meta.dirname, "testing/migrations");
const history = new URL("./testing/history.sql", import.meta.url);
const totals = query(
  "SELECT country, sum(n) AS total FROM totals GROUP BY country",
  {},
);
const events = "CREATE TABLE events (id UInt32, country String) ENGINE=Memory";
const first = [
  { id: 1, country: "GB" },
  { id: 2, country: "US" },
];
const second = [{ id: 3, country: "GB" }];
const write = insert("events", ["id", "country"]);
const expected = [
  { country: "GB", total: 2n },
  { country: "US", total: 1n },
];

const version = query("SELECT version() AS version", {});

// Provisions the pinned container. Its version never depends on the run.
layer(TestServer.layer(), { excludeTestServices: true })(
  "Provisioned server",
  (it) => {
    it.effect("runs the reference version", () =>
      Effect.gen(function* () {
        const db = yield* (yield* TestServer).database({ schema: [] });
        expect(yield* db.query(version, {})).toEqual([
          { version: range.pins[range.reference as "26.8"].version },
        ]);
      }),
    );
  },
);

// Database behaviour belongs to the server version under test.
layer(testServer, { excludeTestServices: true })(
  "Pipeline correctness",
  (it) => {
    it.effect("drops the database when its owning fiber is interrupted", () =>
      Effect.gen(function* () {
        const server = yield* TestServer;
        const observer = yield* server.database({ schema: [] });
        const name = yield* Deferred.make<string>();
        const fiber = yield* Effect.gen(function* () {
          const db = yield* server.database({ schema: [] });
          yield* Deferred.succeed(name, db.name);
          yield* Effect.never;
        }).pipe(Effect.scoped, Effect.forkChild);
        const owned = yield* Deferred.await(name);
        yield* Fiber.interrupt(fiber);
        expect(
          yield* observer.query(
            query(
              "SELECT name FROM system.databases WHERE name = {db:String}",
              { db: "String" },
            ),
            { db: owned },
          ),
        ).toEqual([]);
      }),
    );
    it.effect("compares finalized aggregate states across insert batches", () =>
      Effect.gen(function* () {
        const server = yield* TestServer;
        const schema = [
          events,
          "CREATE TABLE states (country String, n AggregateFunction(count)) ENGINE=AggregatingMergeTree ORDER BY country",
          "CREATE MATERIALIZED VIEW counts TO states AS SELECT country, countState() AS n FROM events GROUP BY country",
        ];
        const single = yield* server.database({ schema });
        const split = yield* server.database({ schema });
        yield* single.insert(write, [...first, ...second]);
        yield* split.insert(write, first);
        yield* split.insert(write, second);
        const read = query(
          "SELECT country, countMerge(n) AS total FROM states GROUP BY country",
          {},
        );
        const app = Effect.gen(function* () {
          return yield* (yield* ClickHouse).query(read, {});
        });
        const rows = yield* app.pipe(Effect.provide(single.layer));
        assertEquivalent(rows, expected);
        assertEquivalent(yield* split.query(read, {}), rows);
      }),
    );
    it.effect("detects averages of per-insert averages", () =>
      Effect.gen(function* () {
        const server = yield* TestServer;
        const schema = [
          events,
          "CREATE TABLE means (n Float64) ENGINE=Memory",
          "CREATE MATERIALIZED VIEW averages TO means AS SELECT avg(id) AS n FROM events",
        ];
        const single = yield* server.database({ schema });
        const split = yield* server.database({ schema });
        yield* single.insert(write, [...first, ...second]);
        yield* split.insert(write, first);
        yield* split.insert(write, second);
        const mean = query("SELECT avg(n) AS mean FROM means", {});
        expect(yield* single.query(mean, {})).toEqual([{ mean: 2 }]);
        expect(yield* split.query(mean, {})).toEqual([{ mean: 2.25 }]);
      }),
    );
    it.effect(
      "detects missing history and compares a verified upgrade with fresh inserts",
      () =>
        Effect.gen(function* () {
          const server = yield* TestServer;
          const upgraded = yield* server.database({
            migrations,
            through: "20261218090000_events",
          });
          yield* upgraded.seed([history]);
          yield* upgraded.migrate("20261218090100_counts");
          expect(yield* upgraded.query(totals, {})).toEqual([]);
          const blocked = yield* Effect.flip(
            upgraded.migrate("20261218090200_ready"),
          );
          expect(blocked.message).toMatch(/counts/);
          yield* upgraded.backfill("counts");
          yield* upgraded.migrate("20261218090200_ready");
          const fresh = yield* server.database({
            migrations,
            through: "20261218090100_counts",
          });
          yield* fresh.seed([history]);
          const recent = "INSERT INTO events VALUES (4,'US')";
          yield* upgraded.seed([recent]);
          yield* fresh.seed([recent]);
          const rows = yield* upgraded.query(totals, {});
          assertEquivalent(rows, [
            { country: "GB", total: 2n },
            { country: "US", total: 2n },
          ]);
          assertEquivalent(rows, yield* fresh.query(totals, {}));
          expect(
            (yield* Effect.flip(fresh.backfill("counts"))).message,
          ).toMatch(/empty isolated destination/);
          yield* upgraded.migrate();
          const rebuilt = yield* server.database({
            migrations,
            through: "20261218090100_counts",
          });
          yield* rebuilt.backfill("counts");
          yield* rebuilt.migrate();
          yield* rebuilt.seed([history, recent]);
          // The changed aggregate applies only to new rows on an existing deployment.
          const diff = compareResults(
            yield* upgraded.query(totals, {}),
            yield* rebuilt.query(totals, {}),
            { key: ["country"] },
          );
          expect(diff.changed).toEqual([
            {
              key: { country: "GB" },
              column: "total",
              expected: 4n,
              actual: 2n,
            },
            {
              key: { country: "US" },
              column: "total",
              expected: 6n,
              actual: 2n,
            },
          ]);
          yield* fresh.seed([history]);
          expect(
            compareResults(yield* fresh.query(totals, {}), rows).equal,
          ).toBe(false);
        }),
    );
  },
);

it("isolates standalone view definitions and reports changed fields", async () => {
  await using server = await createTestServer();
  const definition = (filter: string) =>
    server.database({
      external: [events],
      schema: [
        "CREATE TABLE totals (country String,n UInt64) ENGINE=Memory",
        "CREATE MATERIALIZED VIEW counts TO totals AS SELECT country,count() AS n FROM events " +
          filter +
          " GROUP BY country",
      ],
    });
  await using previous = await definition("");
  await using proposed = await definition("WHERE id != 3");
  await Promise.all([previous.seed([history]), proposed.seed([history])]);
  const before = await previous.query(totals, {});
  assertEquivalent(before, expected);
  const after = await proposed.query(totals, {});
  expect(compareResults(after, before, { key: ["country"] }).changed).toEqual([
    { key: { country: "GB" }, column: "total", expected: 2n, actual: 1n },
  ]);
  await expect(server.database({ schema: ["INVALID SQL"] })).rejects.toThrow(
    /fixture/,
  );
  await proposed.close();
  // Borrow the already running server, preserving client settings and the original DB.
  const url = new URL(previous.url);
  url.searchParams.set("request_timeout", "32100");
  await using borrowed = await createTestServer({ url });
  const child = await borrowed.database({ schema: [events] });
  expect(new URL(child.url).search).toBe(url.search);
  expect(new URL(child.url).pathname).toBe("/" + child.name);
  expect(url.pathname).toBe("/" + previous.name);
  expect(
    await child.query(query("SELECT currentDatabase() AS db", {}), {}),
  ).toEqual([{ db: child.name }]);
  await borrowed.close();
  await expect(borrowed.database({ schema: [] })).rejects.toThrow(/closed/);
  const databases = await previous.query(
    query("SELECT name FROM system.databases WHERE startsWith(name,'cb_')", {}),
    {},
  );
  expect(databases).toEqual([{ name: previous.name }]);
});
