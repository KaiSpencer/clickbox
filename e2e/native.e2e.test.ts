import { exampleFor } from "./native/expected.ts";
import { Effect, Stream, Layer, Context } from "effect";
import { layer, expect } from "@effect/vitest";
import { createClient } from "@clickhouse/client";
import { AnalysisEngine, Database } from "@clickbox/core";
import { analyze } from "@clickbox/analyzer";
import { compileBindings } from "@clickbox/analyzer/query";
import { withoutTerminator } from "@clickbox/core/wasm";
import { query, expectResult } from "clickbox";
import { ClickHouse } from "clickbox/effect";
import { cases, ddl, seeds, description } from "./native/corpus.ts";
import { compare, reference } from "./native/compare.ts";
import { typesFor, transitions } from "./native/transitions.ts";
import { series } from "../scripts/server-series.ts";
import { database, testServer } from "./server.ts";

const setup = Effect.gen(function* () {
  const { url } = yield* database;
  const client = yield* Effect.acquireRelease(
    Effect.sync(() =>
      createClient({ url, clickhouse_settings: { join_use_nulls: 1 } }),
    ),
    (c) => Effect.promise(() => c.close()),
  );
  for (const query of [...ddl, ...seeds])
    yield* Effect.promise(() => client.command({ query }));
  const { rows } = yield* Database.pipe(
    Effect.provide(Database.borrow(client)),
  );
  const [server] = (yield* rows("SELECT version() AS version")) as [
    { version: string },
  ];
  const settings = (yield* rows(
    "SELECT name, value FROM system.settings WHERE name IN (" +
      transitions.map((t) => "'" + t.setting + "'").join(",") +
      ")",
  )) as { name: string; value: string }[];
  for (const { setting, since } of transitions) {
    const enabled = series(server.version)! >= series(since)!;
    // A setting can ship disabled before its default changes. For example,
    // 26.11.26.6 already has the conditional string optimisation.
    const value = settings.find((s) => s.name === setting)?.value;
    expect(value ?? "0", setting).toBe(enabled ? "1" : "0");
  }
  return { client, rows, url, version: server.version };
});
class Native extends Context.Service<Native, Effect.Success<typeof setup>>()(
  "test/Native",
) {}
const nativeDatabaseLayer = Layer.effect(Native)(setup).pipe(
  Layer.provide(testServer),
);
layer(nativeDatabaseLayer, { excludeTestServices: true })(
  "native SQL",
  (it) => {
    for (const fixture of cases) {
      const { name, group, sql, native, params, columns: recorded } = fixture;
      it.effect(group + " / " + name, () =>
        Effect.gen(function* () {
          const { client, rows, url, version } = yield* Native;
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
          );
          expect(info.params, "live parameters").toEqual(fixture.inputs);
          const columns = typesFor(version, name, recorded);
          expect(description(info.row), "live analysis").toEqual(columns);
          const statement = query(
            { compiled: compileBindings(text, info.params) },
            info.params,
            { joinUseNulls: true },
          );
          if (columns !== recorded) {
            const refused = yield* Effect.flip(
              Effect.tryPromise(() =>
                expectResult(statement, recorded).run(client, params),
              ),
            );
            expect(String(refused.cause), "reference contract").toContain(
              "ClickHouse result schema differs from the expected columns",
            );
          }
          const q = expectResult(statement, columns);
          const baseline = yield* Effect.promise(async () =>
            (
              await client.query({
                query: text,
                format: "JSON",
                query_params: native,
                clickhouse_settings: {
                  output_format_json_quote_denormals: 1,
                  output_format_json_quote_64bit_integers: 1,
                  output_format_json_quote_decimals: 1,
                  output_format_decimal_trailing_zeros: 1,
                  output_format_json_map_as_array_of_tuples: 1,
                },
              })
            ).json(),
          );
          expect(baseline.meta, "native metadata").toEqual(
            Object.entries(columns).map(([name, type]) => ({ name, type })),
          );
          const expected =
            fixture.wireExample?.binary ?? reference(columns, baseline.data);
          if (fixture.wireExample)
            expect(baseline.data, "native JSON").toStrictEqual(
              fixture.wireExample.json,
            );
          const example = exampleFor(name, columns);
          if (example)
            compare(fixture, expected, example, "seed and reference");
          compare(
            fixture,
            yield* Effect.promise(() => q.run(client, params)),
            expected,
            "Promise.run",
          );
          compare(
            fixture,
            yield* Effect.promise(() =>
              Array.fromAsync(q.stream(client, params)),
            ),
            expected,
            "Promise.stream",
          );
          yield* Effect.gen(function* () {
            const db = yield* ClickHouse;
            compare(
              fixture,
              yield* db.query(q, params),
              expected,
              "Effect.query",
            );
            compare(
              fixture,
              yield* Stream.runCollect(db.stream(q, params)),
              expected,
              "Effect.stream",
            );
          }).pipe(Effect.provide(ClickHouse.layer(client)));
        }),
      );
    }
    it.effect("binary and nested results", () =>
      Effect.gen(function* () {
        const { client } = yield* Native;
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
      }),
    );
    it.effect("WITH TOTALS excludes the summary row", () =>
      Effect.gen(function* () {
        const { client } = yield* Native;
        const totals = query(
          "SELECT number,count() AS n FROM numbers(2) GROUP BY number WITH TOTALS ORDER BY number",
          {},
        );
        expect(yield* Effect.promise(() => totals.run(client, {}))).toEqual([
          { number: 0n, n: 1n },
          { number: 1n, n: 1n },
        ]);
      }),
    );
    it.effect(
      "join profile drift fails before returning rows",
      () =>
        Effect.gen(function* () {
          const { client } = yield* Native;
          const left = cases.find((c) => c.name === "leftjoin")!;
          const checked = expectResult(
            query(left.sql, {}, { joinUseNulls: true }),
            { id: "UInt64", "s.name": "String" },
          );
          yield* Effect.promise(() =>
            expect(checked.run(client, {})).rejects.toMatchObject({
              _tag: "MalformedResponse",
              message: expect.stringContaining(
                "s.name is Nullable(String), expected String",
              ),
            }),
          );
        }),
      60000,
    );
  },
);
