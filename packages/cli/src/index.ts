#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";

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
  NodeRuntime.runMain(benchmark(args));
} else if (process.argv[2] === "check") {
  const { check } = await loadCli(() => import("./check.ts"));
  NodeRuntime.runMain(check(args));
} else if (process.argv[2] === "lsp") {
  const { start } = await import("@clickbox/lsp");
  start();
} else if (["migrate", "schema", "backfill"].includes(process.argv[2] ?? "")) {
  const { migrate } = await loadCli(() => import("./migrate.ts"));
  NodeRuntime.runMain(
    migrate(
      process.argv[2] === "migrate"
        ? args
        : [process.argv[2] + "-" + (args.shift() ?? ""), ...args],
    ),
  );
} else {
  console.log(
    "Usage: clickbox --version | clickbox init [--dry-run] | clickbox bench [options] | clickbox check [options] [paths...] | clickbox lsp | clickbox migrate --help | clickbox schema --help | clickbox backfill --help",
  );
  if (!["--help", "-h"].includes(process.argv[2] ?? "")) process.exitCode = 1;
}
