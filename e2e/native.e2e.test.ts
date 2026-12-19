import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { AnalysisEngine, Database } from "@clickbox/core";
import { analyze } from "@clickbox/analyzer";
import { compileBindings } from "@clickbox/analyzer/query";
import { withoutTerminator } from "@clickbox/core/wasm";
import { query, expectResult } from "clickbox";
import { cases, ddl, seeds } from "./native/corpus.ts";
import { database, serverTests } from "./server.ts";

// Compare independent native JSON reads with both binary paths. Map objects
// lose duplicate keys in JSON, so check those entries separately below.
function normalize(value: unknown): unknown {
  if (typeof value === "bigint") return String(value);
  if (value instanceof Uint8Array) return new TextDecoder().decode(value);
  if (value === Infinity) return "inf";
  if (typeof value === "string")
    return value
      .replace(/^(\d{4}-\d\d-\d\d)T(.*)Z$/, "$1 $2")
      .replace(/^(-?\d+\.\d*?)0+$/, "$1")
      .replace(/^(\d+)\.$/, "$1");
  if (Array.isArray(value)) return value.map(normalize);
  if (value instanceof Map) return normalize(Object.fromEntries(value));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        normalize(
          (k === "props" || k === "ResourceAttributes") && Array.isArray(v)
            ? Object.fromEntries(v)
            : v,
        ),
      ]),
    );
  return value;
}
serverTests("native SQL", (it) => {
  it.effect(
    "checks metadata, bindings, rows and streams against ClickHouse",
    () =>
      Effect.gen(function* () {
        const { client, db, url } = yield* database;
        for (const sql of [...ddl, ...seeds.map((s) => "INSERT INTO " + s)])
          yield* Effect.promise(() => client.command({ query: sql }));
        expect(Object.keys(cases)).toHaveLength(94);
        const { rows } = yield* Database.pipe(Effect.provide(db));
        for (const [key, { sql, p, raw }] of Object.entries(cases)) {
          const text = withoutTerminator(
            sql.replace(
              "default.events",
              new URL(url).pathname.slice(1) + ".events",
            ),
          );
          const info = yield* analyze(text).pipe(
            Effect.provideService(AnalysisEngine, {
              rows,
              samples: { col: "id" },
            }),
            Effect.mapError(
              (e) => new Error(key + ": " + e.message, { cause: e }),
            ),
          );
          const q = expectResult(
            query(
              { compiled: compileBindings(text, info.params) },
              info.params,
            ),
            info.row,
          );
          yield* Effect.tryPromise({
            try: async () => {
              const baseline = await (
                await client.query({
                  query: text,
                  format: "JSON",
                  query_params: raw,
                  clickhouse_settings: {
                    output_format_json_quote_denormals: 1,
                    output_format_json_quote_64bit_integers: 1,
                    output_format_json_quote_decimals: 1,
                  },
                })
              ).json();
              // ClickHouse JSON prints the shortest decimal that round-trips to Float32.
              if (key === "quantile")
                for (const row of baseline.data as { p: number }[])
                  row.p = Math.fround(row.p);
              const results = await q.run(client, p);
              const streaming = await Array.fromAsync(q.stream(client, p));
              const ordered = (data: unknown[]) =>
                data.map((row) => JSON.stringify(normalize(row))).sort();
              expect(ordered(results), key).toEqual(ordered(baseline.data));
              expect(ordered(streaming), key).toEqual(ordered(baseline.data));
              if (key === "complex")
                expect(results[0]?.props).toEqual([
                  ["x", 1n],
                  ["x", null],
                ]);
            },
            catch: (cause) => new Error(key + ": " + String(cause), { cause }),
          });
        }
        const nested = query(
          "SELECT unhex('ff00')::FixedString(2) AS binary, [toUInt128(7)] AS wide, toNullable(toIPv4('127.0.0.1')) AS addr, map('k',toInt128(-1)) AS entries, toNullable(state) AS status FROM misc",
          {},
        );
        expect(yield* Effect.promise(() => nested.run(client, {}))).toEqual([
          {
            binary: new Uint8Array([255, 0]),
            wide: [7n],
            addr: "127.0.0.1",
            entries: [["k", -1n]],
            status: "ok",
          },
        ]);
        const totals = query(
          "SELECT number,count() AS n FROM numbers(2) GROUP BY number WITH TOTALS ORDER BY number",
          {},
        );
        expect(yield* Effect.promise(() => totals.run(client, {}))).toEqual([
          { number: 0n, n: 1n },
          { number: 1n, n: 1n },
        ]);
        const left = cases.leftjoin!;
        const checked = expectResult(
          query(left.sql, {}, { joinUseNulls: true }),
          { id: "UInt64", "s.name": "String" },
        );
        yield* Effect.promise(() =>
          expect(checked.run(client, {})).rejects.toMatchObject({
            _tag: "MalformedResponse",
          }),
        );
      }),
    60000,
  );
});
