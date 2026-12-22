import { expect } from "@effect/vitest";
import { Cause, Effect, Schema } from "effect";
import { AnalysisEngine, Database } from "@clickbox/core";
import { analyze } from "@clickbox/analyzer";
import { compileBindings } from "@clickbox/analyzer/query";
import { describe, query } from "clickbox";
import { ClickHouse } from "clickbox/effect";
import type { Fields, Value } from "clickbox/sql";
import { database, serverTests } from "./server.ts";

const setup = Effect.gen(function* () {
  const target = yield* database;
  yield* target.seed([
    `CREATE TABLE tickets (
      id UInt64, status Enum8('open' = 1, 'closed' = 2, 'it\\'s \\\\ 🪿' = 3),
      label LowCardinality(String),
      wide Enum16('closed' = 1, 'open' = 1000, 'it\\'s \\\\ 🪿' = -5),
      optional Nullable(Enum8('it\\'s \\\\ 🪿' = 1, 'closed' = 2, 'open' = 3)),
      codes Array(Enum16('open' = 7, 'closed' = 8, 'it\\'s \\\\ 🪿' = 9)),
      tags Array(LowCardinality(String))
    ) ENGINE = MergeTree ORDER BY (status, id) SETTINGS index_granularity = 8`,
    `INSERT INTO tickets SELECT number,
      multiIf(number < 100, 'open', number < 200, 'closed', 'it\\'s \\\\ 🪿') AS name,
      name, name, name, [name], [name] FROM numbers(300)`,
  ]);
  // The same steps as a .sql import: analyze, compile, then run.
  const load = Effect.fn(function* (sql: string) {
    const { params } = yield* Effect.flatMap(Database, (db) =>
      analyze(sql).pipe(Effect.provideService(AnalysisEngine, db)),
    ).pipe(Effect.provide(target.db));
    return query({ compiled: compileBindings(sql, params) }, params);
  });
  const total = Effect.fn(function* (
    where: string,
    values: Record<string, Value>,
  ) {
    const loaded = yield* load(
      "SELECT count() AS n, any(toString(status)) AS found FROM tickets WHERE " +
        where,
    );
    const [row] = yield* Effect.promise(() =>
      loaded.run(target.client, values),
    );
    return [row?.n, row?.found];
  });
  return { client: target.client, load, total };
});

serverTests("Enum parameters", (it) => {
  it.effect("match columns by name, whatever order the names are in", () =>
    Effect.gen(function* () {
      const { client, total } = yield* setup;
      // Bound natively, ClickHouse compares the numbers and finds open tickets.
      const native = yield* Effect.promise(async () => {
        const result = await client.query({
          query:
            "SELECT DISTINCT toString(status) AS s FROM tickets WHERE status = {s:Enum('closed', 'open')}",
          query_params: { s: "closed" },
          format: "JSONEachRow",
        });
        return result.json();
      });
      expect(native).toEqual([{ s: "open" }]);

      const reversed = "{s:Enum('closed', 'open')}";
      for (const column of ["status", "label", "wide", "optional"]) {
        expect(
          yield* total(`${column} = ${reversed}`, { s: "closed" }),
        ).toEqual([100n, "closed"]);
        expect(
          yield* total(`${column} IN {s:Array(Enum('closed'))}`, {
            s: ["closed"],
          }),
        ).toEqual([100n, "closed"]);
      }
      const optional = "{s:Nullable(Enum('closed', 'open'))}";
      const filter = `(${optional} IS NULL OR status = ${optional})`;
      expect(yield* total(filter, { s: "open" })).toEqual([100n, "open"]);
      expect((yield* total(filter, { s: null }))[0]).toBe(300n);
      expect(
        (yield* total("status = {s:Enum('gone')}", { s: "gone" }))[0],
      ).toBe(0n);
      const quoted = "it's \\ 🪿";
      expect(
        yield* total("status = {s:Enum('it\\'s \\\\ 🪿', 'open')}", {
          s: quoted,
        }),
      ).toEqual([100n, quoted]);
      expect(
        yield* total(
          "(status, id) = {s:Tuple(Enum('it\\'s \\\\ 🪿', 'open'), UInt64)}",
          { s: [quoted, 250n] },
        ),
      ).toEqual([1n, quoted]);
    }),
  );

  it.effect("match nothing when the column lacks the name", () =>
    Effect.gen(function* () {
      const { total } = yield* setup;
      const names = "Enum('gone', 'open')";
      const count = Effect.fn(function* (
        where: string,
        values: Record<string, Value>,
      ) {
        return (yield* total(where, values))[0];
      });
      for (const column of ["status", "wide", "label", "optional"]) {
        const gone = { s: "gone" };
        expect(yield* count(`${column} = {s:${names}}`, gone)).toBe(0n);
        expect(yield* count(`${column} != {s:${names}}`, gone)).toBe(300n);
        const list = `{s:Array(${names})}`;
        expect(yield* count(`${column} IN ${list}`, { s: [] })).toBe(0n);
        expect(yield* count(`${column} NOT IN ${list}`, { s: [] })).toBe(300n);
        const both = total(`${column} IN ${list}`, { s: ["gone", "open"] });
        // ClickHouse converts an IN list strictly for a Nullable(Enum).
        if (column === "optional") {
          const exit = yield* Effect.exit(both);
          expect(exit._tag === "Failure" && Cause.pretty(exit.cause)).toContain(
            "Unknown element 'gone' for enum",
          );
        } else expect((yield* both)[0]).toBe(100n);
      }
      const list = `{s:Array(${names})}`;
      for (const column of ["codes", "tags"]) {
        const has = `has(${column}, {s:${names}})`;
        expect(yield* count(has, { s: "open" })).toBe(100n);
        expect(yield* count(has, { s: "gone" })).toBe(0n);
        const any = `hasAny(${column}, ${list})`;
        expect(yield* count(any, { s: ["gone", "open"] })).toBe(100n);
        expect(yield* count(any, { s: [] })).toBe(0n);
        const all = `hasAll(${column}, ${list})`;
        expect(yield* count(all, { s: ["open"] })).toBe(100n);
        expect(yield* count(all, { s: [] })).toBe(300n);
      }
    }),
  );

  it.effect("select a name as String", () =>
    Effect.gen(function* () {
      const { client, load } = yield* setup;
      const loaded = yield* load(
        "SELECT {s:Enum('closed', 'open')} AS s, {n:Nullable(Enum('open'))} AS n, {l:Array(Enum('open'))} AS l FROM tickets LIMIT 1",
      );
      expect(yield* Effect.promise(() => describe(client, loaded))).toEqual({
        s: "String",
        n: "Nullable(String)",
        l: "Array(String)",
      });
      for (const row of [
        { s: "open", n: null, l: [] },
        { s: "closed", n: "open", l: ["open"] },
      ])
        expect(yield* Effect.promise(() => loaded.run(client, row))).toEqual([
          row,
        ]);
    }),
  );

  it.effect("still use the sorting key", () =>
    Effect.gen(function* () {
      const { client } = yield* setup;
      const granules = (
        filter: string,
        params: Fields = {},
        values: Record<string, Value> = {},
      ) =>
        Effect.promise(async () => {
          const sql =
            "EXPLAIN indexes = 1 SELECT id FROM tickets WHERE " + filter;
          const compiled = compileBindings(sql, params);
          const rows = await query({ compiled }, params).run(client, values);
          return rows.flatMap(
            (r) => /Granules: \d+\/\d+/.exec(String(r.explain)) ?? [],
          );
        });
      const fixed = yield* granules("status = 'closed'");
      expect(fixed).not.toEqual(yield* granules("1"));
      const names = "Enum('closed', 'open')";
      expect(
        yield* granules(`status = {s:${names}}`, { s: names }, { s: "closed" }),
      ).toEqual(fixed);
    }),
  );

  it.effect("describe names at runtime and refuse a bad declaration", () =>
    Effect.gen(function* () {
      const { client, load } = yield* setup;
      const sql =
        "SELECT id, {t:Tuple(Enum('it\\'s', 'b'), UInt8)} AS t FROM tickets WHERE status = {s:Enum('open', 'closed')}";
      const loaded = yield* load(sql);
      expect(yield* Effect.promise(() => describe(client, loaded))).toEqual({
        id: "UInt64",
        t: "Tuple(String, UInt8)",
      });
      const { Params } = yield* Effect.flatMap(ClickHouse, (db) =>
        db.describe(loaded),
      ).pipe(Effect.provide(ClickHouse.layer(client)));
      const accepts = Schema.is(Params);
      expect(accepts({ s: "open", t: ["b", 1] })).toBe(true);
      expect(accepts({ s: "gone", t: ["b", 1] })).toBe(false);
      // Clickbox leaves the numbers for ClickHouse to check.
      for (const type of ["Enum('a', 'b' = 1)", "Enum8('a' = 300)"])
        yield* Effect.flip(
          load(`SELECT id FROM tickets WHERE status = {s:${type}}`),
        );
    }),
  );
});
