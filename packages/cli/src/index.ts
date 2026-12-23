#!/usr/bin/env node
import type { Effect } from "effect/Effect";
import { projectArgs, projectCommands } from "./args.ts";

// The ClickHouse WASM packages load node:wasi at import time. Keep that
// one startup notice out of CLI diagnostics, including JSON mode.
function loadCli<T>(load: () => Promise<T>) {
  const emit = process.emitWarning;
  process.emitWarning = new Proxy(emit, {
    apply(target, self, args) {
      if (
        args[0] ===
          "WASI is an experimental feature and might change at any time" &&
        args[1] === "ExperimentalWarning"
      )
        return;
      return Reflect.apply(target, self, args);
    },
  });
  return load().finally(() => {
    process.emitWarning = emit;
  });
}
// Load the runtime with the command, so --version and usage stay immediate.
// A command succeeds with its exit code.
const run = (command: Effect<number | void, unknown>) =>
  Promise.all([
    import("@effect/platform-node/NodeRuntime"),
    import("effect/Effect"),
  ]).then(([{ runMain }, { map }]) =>
    runMain(
      map(command, (exitCode) => {
        if (exitCode) process.exitCode = exitCode;
      }),
    ),
  );
const args = process.argv.slice(3);
declare const __CLICKBOX_VERSION__: string;
if (["--version", "-v"].includes(process.argv[2] ?? ""))
  console.log(__CLICKBOX_VERSION__);
else if (process.argv[2] === "init") {
  try {
    (await import("./init.ts")).init(args);
  } catch (error) {
    console.error(
      error instanceof Error ? error.message : "Could not initialize project",
    );
    process.exitCode = 1;
  }
} else if (process.argv[2] === "bench") {
  const { benchmark } = await loadCli(() => import("./bench/index.ts"));
  await run(benchmark(args));
} else if (process.argv[2] === "check") {
  const { check } = await loadCli(() => import("./check.ts"));
  await run(check(args));
} else if (process.argv[2] === "ci") {
  const { ci } = await loadCli(() => import("./ci/index.ts"));
  await run(ci(args));
} else if (process.argv[2] === "explain") {
  const { explain } = await loadCli(() => import("./explain.ts"));
  await run(explain(args));
} else if (process.argv[2] === "insights") {
  const { insights } = await loadCli(() => import("./insights/index.ts"));
  await run(insights(args));
} else if (process.argv[2] === "dev") {
  // Handles signals itself, so it can return the exit code of its command.
  const { dev } = await loadCli(() => import("./dev/index.ts"));
  dev(args);
} else if (process.argv[2] === "lsp") {
  const { start } = await import("@clickbox/lsp");
  start();
} else if (projectCommands.includes(process.argv[2] ?? "")) {
  const { migrate } = await loadCli(() => import("./migrate.ts"));
  await run(migrate(projectArgs(process.argv.slice(2))));
} else {
  console.log(
    "Usage: clickbox --version | clickbox init [--dry-run] | clickbox bench [options] | clickbox check [options] [paths...] | clickbox ci [--base <revision>] | clickbox dev [options] [-- command] | clickbox explain [options] <query.sql> | clickbox insights [options] | clickbox lsp | clickbox migrate --help | clickbox schema --help | clickbox backfill --help | clickbox rebuild --help",
  );
  if (!["--help", "-h"].includes(process.argv[2] ?? "")) process.exitCode = 1;
}
