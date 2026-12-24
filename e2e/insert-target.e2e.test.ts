import { expect } from "@effect/vitest";
import { Cause, Effect } from "effect";
import { randomUUID } from "node:crypto";
import { Database } from "@clickbox/core";
import { database, oldAnalyzer, serverTests } from "./server.ts";

const OLD_ANALYZER = "enable_analyzer = 0";
const SETTINGS = [
  "",
  OLD_ANALYZER,
  // Clickbox sends these. Otherwise ClickHouse can queue this insert.
  "async_insert = 0, async_insert_max_data_size = 0, wait_for_async_insert = 1",
  "enable_scalar_subquery_optimization = 0",
  "optimize_trivial_insert_select = 1, max_insert_threads = 4",
  "parallel_distributed_insert_select = 2",
  "use_query_cache = 1, query_cache_nondeterministic_function_handling = 'save', query_cache_system_table_handling = 'save'",
];

// The copy of a rebuild names its table, so an insert that arrives late could
// write to the next copy. A condition on the UUID can only stop that if the
// server picks the target before it evaluates the condition. If a version of
// ClickHouse changes that order, these tests must fail.
serverTests("Target of an INSERT", (it) => {
  const fixture = Effect.gen(function* () {
    const target = yield* database;
    const db = yield* Effect.gen(function* () {
      return yield* Database;
    }).pipe(Effect.provide(target.db));
    const create = (name: string) =>
      db.command(`CREATE TABLE ${name} (n UInt64) ENGINE=MergeTree ORDER BY n`);
    yield* create("t");
    yield* db.command("INSERT INTO t SELECT number FROM numbers(1000)");
    const count = (name: string) =>
      Effect.map(
        db.rows(`SELECT toUInt32(count()) AS n FROM ${name}`),
        (rows) => (rows as [{ n: number }])[0].n,
      );
    const old = yield* oldAnalyzer(db.rows);
    const settings = SETTINGS.filter((s) => old || s !== OLD_ANALYZER);
    return { db, create, count, all: settings };
  });

  // Together with the next test: the condition starts after the server has found
  // the target, and the server does not look for it again later.
  it.effect("is found before the condition starts", () =>
    Effect.gen(function* () {
      const { db, create, all } = yield* fixture;
      yield* create("present");
      const condition =
        "(SELECT throwIf(sum(sleepEachRow(0.01)) = 0, 'evaluated') FROM numbers(5) SETTINGS max_block_size = 1) = 0";
      const sent = yield* Effect.forEach(
        all.flatMap((settings) =>
          ["missing", "present"].map((table) => ({ settings, table })),
        ),
        ({ settings, table }) =>
          Effect.gen(function* () {
            const id = randomUUID();
            const suffix = settings && " SETTINGS " + settings;
            yield* Effect.flip(
              db.command(
                `INSERT INTO ${table} (n) SELECT n FROM t WHERE ${condition}${suffix}`,
                id,
              ),
            );
            return { settings, table, id };
          }),
        { concurrency: 4 },
      );
      yield* db.command("SYSTEM FLUSH LOGS query_log");
      const results = yield* Effect.forEach(sent, ({ settings, table, id }) =>
        Effect.map(
          db.rows(
            "SELECT exception_code AS code, toUInt32(ProfileEvents['SleepFunctionCalls']) AS slept FROM system.query_log WHERE query_id = {id:String} AND type != 'QueryStart'",
            { id },
          ),
          (rows) => ({ settings, table, rows }),
        ),
      );
      // UNKNOWN_TABLE without a single sleep. With the table, the condition ran.
      expect(results).toEqual(
        sent.map(({ settings, table }) => ({
          settings,
          table,
          rows: [
            table === "missing"
              ? { code: 60, slept: 0 }
              : { code: 395, slept: 5 },
          ],
        })),
      );
    }),
  );

  it.effect("is not chosen again while the condition is evaluated", () =>
    Effect.gen(function* () {
      const { db, create, count, all } = yield* fixture;
      // True, but it takes about four seconds.
      const slow =
        "(SELECT sum(sleepEachRow(0.1)) FROM numbers(40) SETTINGS max_block_size = 1) = 0";
      // Replaces the table while the server evaluates the condition.
      const replaceDuring = Effect.fn("Test.replaceDuring")(function* (
        table: string,
        sql: string,
      ) {
        const id = randomUUID();
        yield* create(table);
        const active = Effect.map(
          db.rows(
            "SELECT toUInt32(ProfileEvents['SleepFunctionCalls']) AS slept FROM system.processes WHERE query_id = {id:String}",
            { id },
          ),
          (rows) => rows as { slept: number }[],
        );
        const replace = Effect.gen(function* () {
          while (!(yield* active)[0]?.slept) yield* Effect.sleep("50 millis");
          yield* db.command(`RENAME TABLE ${table} TO ${table}_old`);
          yield* create(table);
          // The condition sleeps 40 times. If it had ended by now, the server
          // could have chosen the target after it, but before the new table.
          const slept = (yield* active)[0]?.slept;
          expect(slept, sql).toBeGreaterThan(0);
          expect(slept, sql).toBeLessThan(40);
        }).pipe(Effect.timeout("20 seconds"));
        yield* Effect.all([db.command(sql, id), replace], {
          concurrency: "unbounded",
        });
      });
      // One failure does not hide the others.
      const results = yield* Effect.forEach(
        all,
        (settings, i) =>
          Effect.gen(function* () {
            const table = "t_" + i;
            const suffix = settings && " SETTINGS " + settings;
            yield* replaceDuring(
              table,
              `INSERT INTO ${table} (n) SELECT n FROM t WHERE ${slow}${suffix}`,
            );
            return [yield* count(table + "_old"), yield* count(table)];
          }).pipe(
            Effect.catchCause((cause) => Effect.succeed(Cause.pretty(cause))),
            Effect.map((rows) => ({ settings, rows })),
          ),
        { concurrency: "unbounded" },
      );
      expect(results).toEqual(
        results.map(({ settings }) => ({ settings, rows: [1000, 0] })),
      );

      // The other order would fill the new table. This shows that the test sees it.
      yield* replaceDuring("other", `SELECT ${slow}`);
      yield* db.command("INSERT INTO other (n) SELECT n FROM t");
      expect([yield* count("other_old"), yield* count("other")]).toEqual([
        0, 1000,
      ]);
    }),
  );
});
