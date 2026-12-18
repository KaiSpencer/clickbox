#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";

const args = process.argv.slice(3);
if (process.argv[2] === "check") {
  const { check } = await import("./check.ts");
  NodeRuntime.runMain(check(args));
} else if (process.argv[2] === "lsp") {
  const { start } = await import("@clickbox/lsp");
  start();
} else if (process.argv[2] === "migrate") {
  const { migrate } = await import("./migrate.ts");
  NodeRuntime.runMain(migrate(args));
} else {
  console.log(
    "Usage: clickbox check [options] [paths...] | clickbox lsp | clickbox migrate --help",
  );
  if (!["--help", "-h"].includes(process.argv[2] ?? "")) process.exitCode = 1;
}
