import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem } from "effect";
import { analyze } from "@clickbox/analyzer";
import {
  Projects,
  openProject,
  engineFor,
  closeProject,
} from "@clickbox/analyzer/project";
import { baseline, stats, ms } from "../../../tests/perf/metrics.ts";

delete process.env.CLICKBOX_URL;
const benchmark = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped();
  const dir = join(root, "20260101000000_bench");
  yield* fs.makeDirectory(dir);
  const rows = [];
  let count = 0;
  for (const size of [1, 10, 50, 100]) {
    while (count < size) {
      count++;
      yield* fs.writeFileString(
        join(dir, String(count).padStart(3, "0") + "_table.sql"),
        `CREATE TABLE events${count} (id UInt64, name String) ENGINE=MergeTree ORDER BY id`,
      );
    }
    const rebuild: number[] = [],
      warm: number[] = [];
    for (let i = 0; i < 6; i++) {
      const start = performance.now();
      yield* openProject("bench", join(root, "tsconfig.json"), ".");
      const engine = yield* engineFor("bench");
      const query = (n: number) =>
        analyze(`SELECT id, name AS n${n} FROM events${size}`).pipe(
          Effect.provideContext(engine),
        );
      yield* query(0);
      if (i > 0) rebuild.push(performance.now() - start);
      for (let j = 1; j <= 10; j++) {
        const t = performance.now();
        yield* query(j);
        if (i > 0) warm.push(performance.now() - t);
      }
      yield* closeProject("bench");
    }
    rows.push({ size, rebuild: stats(rebuild), warm: stats(warm) });
  }
  return rows;
});
const prior = baseline<{ rows: Effect.Success<typeof benchmark> }>(
  process.argv.slice(2),
);
const rows = await Effect.runPromise(
  benchmark.pipe(
    Effect.scoped,
    Effect.provide([Projects.layer, NodeServices.layer]),
  ),
);
mkdirSync(".profiles", { recursive: true });
const file = join(mkdtempSync(".profiles/mapper-"), "benchmark.json");
writeFileSync(
  file,
  JSON.stringify({ node: process.version, rows }, null, 2) + "\n",
);
console.table(
  rows.map(({ size, rebuild, warm }) => {
    const old = prior?.rows.find((r) => r.size === size);
    return {
      size,
      rebuildMs: rebuild.p50,
      warmMs: warm.p50,
      warmP95Ms: warm.p95,
      ...(old
        ? {
            rebuildDeltaMs: ms(rebuild.p50 - old.rebuild.p50),
            warmDeltaMs: ms(warm.p50 - old.warm.p50),
          }
        : {}),
    };
  }),
);
console.log(file);
