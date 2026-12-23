import { database } from "@clickbox/core/benchmark";
import * as E from "effect/Effect";
import { migrationStatements } from "@clickbox/core/lexer";
import { randomUUID } from "node:crypto";
import { inserts } from "../fixtures.ts";
import type { Snapshot, Workload } from "./workload.ts";

// Preserve decimal and integer text without a lossy JSON number round trip.
export function canonical(text: string, ordered = false) {
  const [names, types, ...rows] = text.trimEnd().split("\n");
  if (!names || !types) throw Error("Incomplete result");
  return (
    names + "\n" + types + "\n" + (ordered ? rows : rows.sort()).join("\n")
  );
}
/**
 * The rows that a batch put into its table. A query can filter some of the rows
 * asked for, and those written include what a view writes to other tables.
 */
export const inserted = (asked: number, written: number) =>
  // Not every engine reports what it wrote.
  Math.min(asked, written || asked);
export type Sample = {
  ms: number;
  rows: number;
  bytes: number;
  memory: number;
  marks: number;
};
export const run = (
  work: Workload,
  head: Snapshot,
  base: Snapshot | undefined,
  runs: number,
  warmup: number,
) =>
  E.scoped(
    E.gen(function* () {
      const sides = base
        ? (["baseline", "candidate"] as const)
        : (["candidate"] as const);
      type Side = (typeof sides)[number];
      const ordered = (i: number) => (i % 2 ? [...sides].reverse() : sides);
      const { cmd, rows, insert, execute: perform } = yield* database;
      const version = (yield* rows<{ v: string }>("SELECT version() AS v"))[0]!
        .v;
      const schema = { baseline: base ?? head, candidate: head };
      for (const db of sides) {
        yield* cmd("default", "CREATE DATABASE " + db);
        for (const file of schema[db].ddl)
          for (const sql of yield* migrationStatements(file))
            yield* cmd(db, sql);
      }
      const loads = [];
      for (const fixture of work.fixtures) {
        const { table, rows: count } = fixture;
        const rates = { baseline: [] as number[], candidate: [] as number[] };
        let loaded: number | undefined;
        for (const [i, load] of (yield* inserts(fixture)).entries()) {
          const batch = "sql" in load ? load.batch : undefined;
          for (const db of batch ? ordered(i) : sides) {
            const start = performance.now();
            const result =
              "file" in load
                ? yield* insert(db, table, load.file, load.format)
                : yield* cmd(db, load.sql, batch, load.settings);
            const elapsed = performance.now() - start;
            const written = Number(result.summary?.written_rows ?? 0);
            if (!batch) loaded = written;
            // The first batch of several only warms up.
            if (!batch || i || count === 1)
              rates[db].push(
                ((batch ? inserted(batch.size, written) : written) * 1000) /
                  elapsed,
              );
          }
        }
        loads.push({ table, count: loaded ?? count, ...rates });
      }
      // The rows asked for or written can differ from those stored: a query can
      // filter, and a view can write to other tables. Not every engine can be
      // read, so keep the number from above when this fails.
      for (const load of loads)
        load.count = yield* rows<{ count: string }>(
          `SELECT count() AS count FROM candidate.\`${load.table}\``,
        ).pipe(
          E.map(([row]) => Number(row!.count)),
          E.catch(() => E.succeed(load.count)),
        );
      const sizes = { baseline: 0, candidate: 0 };
      for (const db of sides)
        sizes[db] = Number(
          (yield* rows<{ size: string }>(
            "SELECT sum(bytes_on_disk) AS size FROM system.parts WHERE active AND database={db:String}",
            { db },
          ))[0]!.size,
        );
      const cases = [];
      for (const [index, test] of work.tests.entries()) {
        const plans = { baseline: "", candidate: "" },
          results = { baseline: "", candidate: "" };
        const added = !!base && base.queries[index] === undefined;
        const sql = {
          baseline: schema.baseline.queries[index] ?? "",
          candidate: head.queries[index]!,
        };
        const active = (i: number) =>
          ordered(i).filter((db) => !added || db === "candidate");
        const execute = (db: Side, query: string, id: string) =>
          perform(db, query, id, test.params);
        for (const db of active(0))
          plans[db] = (yield* execute(
            db,
            "EXPLAIN indexes=1 " + sql[db],
            randomUUID(),
          ))
            .trimEnd()
            .split("\n")
            .slice(2)
            .map((line) => JSON.parse(line)[0])
            .join("\n");
        for (let i = -warmup; i < runs; i++)
          for (const db of active(i)) {
            const value = canonical(
              yield* execute(db, sql[db], `trial-${index}-${db}-${i}`),
              test.ordered,
            );
            if (i === -warmup) results[db] = value;
            else if (test.results !== "ignore" && results[db] !== value)
              throw Error("Unstable results for " + test.name);
          }
        cases.push({
          name: test.name,
          added,
          results: test.results ?? "report",
          changed:
            test.results !== "ignore" &&
            !!base &&
            !added &&
            results.baseline !== results.candidate,
          plans,
          sql,
        });
      }
      yield* cmd("default", "SYSTEM FLUSH LOGS");
      const metrics = yield* rows<
        Sample & { query_id: string }
      >(`SELECT query_id, query_duration_ms AS ms, read_rows AS rows, read_bytes AS bytes,
 memory_usage AS memory, ProfileEvents['SelectedMarks'] AS marks
 FROM system.query_log WHERE type='QueryFinish' AND startsWith(query_id,'trial-')`);
      const log = new Map(metrics.map((r) => [r.query_id, r]));
      return {
        version,
        base: base?.label,
        head: head.label,
        runs,
        warmup,
        loads,
        sizes,
        cases: cases.map((c, i) => {
          const samples = (db: Side) =>
            Array.from({ length: runs }, (_, j) => {
              const m = log.get(`trial-${i}-${db}-${j}`);
              if (!m)
                throw Error("Missing query log measurement for " + c.name);
              return {
                ms: Number(m.ms),
                rows: Number(m.rows),
                bytes: Number(m.bytes),
                memory: Number(m.memory),
                marks: Number(m.marks),
              };
            });
          return {
            ...c,
            baseline: base && !c.added ? samples("baseline") : [],
            candidate: samples("candidate"),
          };
        }),
      };
    }),
  );
export type Report = E.Success<ReturnType<typeof run>>;
