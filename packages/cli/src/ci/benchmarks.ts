import { loadModule } from "@clickbox/core/platform";
import * as Effect from "effect/Effect";
import { globSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { run } from "../bench/engine.ts";
import { markdown, summary, verdict } from "../bench/report.ts";
import {
  NoSchema,
  schemaDirectory,
  snapshot,
  workload,
  type Snapshot,
} from "../bench/workload.ts";
import type { Options } from "../config.ts";
import type { project } from "../discovery.ts";
import type { Benchmarks } from "./report.ts";

const directoryOf = (root: string, options: Options) =>
  resolve(root, options.directory ?? "benchmarks");

export const hasBenchmarks = (root: string, options: Options = {}) =>
  globSync("**/*.bench.ts", { cwd: directoryOf(root, options) }).length > 0;

/** The benchmarks of a branch, or undefined when it changes nothing they use. */
export const prepare = Effect.fn("CI.benchmarks")(function* (
  target: ReturnType<typeof project>,
  options: Options = {},
  commit: string,
) {
  const work = yield* workload(directoryOf(target.root, options));
  const { root, migrations } = target;
  const head = snapshot(root, schemaDirectory(migrations), work.tests);
  // The branch can be the one that adds schema/, or the first schema.
  let base: Snapshot | undefined;
  for (const directory of [
    resolve(dirname(migrations), "schema"),
    migrations,
  ]) {
    try {
      base = snapshot(root, directory, work.tests, commit, true);
      break;
    } catch (error) {
      if (!(error instanceof NoSchema)) throw error;
    }
  }
  if (
    base &&
    isDeepStrictEqual([base.ddl, base.queries], [head.ddl, head.queries])
  )
    return undefined;
  return Effect.fn("CI.measure")(function* (html?: string) {
    const result = yield* run(
      work,
      head,
      base,
      options.iterations ?? 10,
      options.warmup ?? 2,
    );
    const items = summary(result, options);
    if (html) {
      const { render } = yield* loadModule(() => import("../bench/html.ts"));
      writeFileSync(html, yield* render(result, items));
    }
    const cases = result.cases.map((c, i) => {
      const { status } = items[i]!;
      const { regression, directions } = verdict(
        c.baseline,
        c.candidate,
        options.thresholds,
      );
      return {
        name: c.name,
        status,
        regression,
        changed: c.changed,
        directions,
        fails:
          (regression && !!options.failOnRegression) ||
          (c.changed && (!!options.failOnChange || c.results === "equal")),
      };
    });
    const report: Benchmarks = {
      version: result.version,
      compared: !!base,
      cases,
    };
    return { report, text: markdown(result, items) };
  });
});
