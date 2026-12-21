import { database } from "@clickbox/core/benchmark";
import * as E from "effect/Effect";
import { migrationStatements } from "@clickbox/core/lexer";
import { randomUUID } from "node:crypto";
import type { Snapshot, Workload } from "./workload.ts";

// Preserve decimal and integer text without a lossy JSON number round trip.
export function canonical(text: string, ordered = false) {
  const [names, types, ...rows] = text.trimEnd().split("\n");
  if (!names || !types) throw Error("Incomplete result");
  return (
    names + "\n" + types + "\n" + (ordered ? rows : rows.sort()).join("\n")
  );
}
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
      for (const { table, source, format, rows: count } of work.fixtures) {
        const rates = { baseline: [] as number[], candidate: [] as number[] };
        if (format || !source.includes("{size:UInt64}")) {
          let loaded = 0;
          for (const db of sides) {
            const start = performance.now();
            const result = format
              ? yield* insert(db, table, source, format)
              : yield* cmd(
                  db,
                  /^\s*INSERT\s/i.test(source)
                    ? source
                    : "INSERT INTO " + table + " " + source,
                );
            const elapsed = performance.now() - start;
            loaded = Number(result.summary?.written_rows ?? 0);
            rates[db].push((loaded * 1000) / elapsed);
          }
          loads.push({ table, count: loaded, ...rates });
          continue;
        }
        const batch = Math.ceil(count / 5);
        for (let offset = 0; offset < count; offset += batch) {
          const size = Math.min(batch, count - offset);
          for (const db of ordered(offset / batch)) {
            const start = performance.now();
            yield* cmd(db, "INSERT INTO " + table + " " + source, {
              offset,
              size,
            });
            const elapsed = performance.now() - start;
            if (offset || count === 1) rates[db].push((size * 1000) / elapsed);
          }
        }
        loads.push({ table, count, ...rates });
      }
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
