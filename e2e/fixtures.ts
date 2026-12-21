import { globSync } from "node:fs";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { Effect, FileSystem } from "effect";
import { expect } from "vitest";
import { Database } from "@clickbox/core";
import * as Migrator from "@clickbox/migrations";

export const root = import.meta.dirname;
export const migrations = join(root, "migrations");
// Absolute, so callers can run the CLI from any working directory.
export const cli = join(root, "../packages/cli/dist/index.js");
export const check = [
  join(root, "../node_modules/.bin/tsrs"),
  "--runExternalCode",
  "--noEmit",
] as const;

// Never inherit an application database, including when compiling the fixture.
const execute = (
  [file, ...args]: readonly [string, ...string[]],
  url?: string,
  cwd = root,
) =>
  Effect.tryPromise({
    try: (signal) =>
      promisify(execFile)(file, args, {
        cwd,
        signal,
        env: { ...process.env, CLICKBOX_URL: url },
      }),
    catch: (error) =>
      error as Error & {
        code?: number | string;
        stdout?: string;
        stderr?: string;
      },
  });

export const run = Effect.fn("Fixture.run")(function* (
  command: readonly [string, ...string[]],
  url?: string,
  failure?: RegExp | readonly RegExp[],
  cwd?: string,
) {
  const result = yield* Effect.result(execute(command, url, cwd));
  if (result._tag === "Failure") {
    if (!failure) {
      // execFile omits stdout from the error message. The CLI writes its
      // structured diagnostics there, even when it exits unsuccessfully.
      if (command[1] === cli && command.includes("--json")) {
        const line = result.failure.stdout?.trim();
        if (line?.startsWith('{"error":'))
          return yield* Effect.fail(new Error(line, { cause: result.failure }));
      }
      return yield* Effect.fail(result.failure);
    }
    const output =
      (result.failure.stdout ?? "") + (result.failure.stderr ?? "");
    for (const pattern of failure instanceof RegExp ? [failure] : failure) {
      if (!pattern.test(output))
        return yield* Effect.fail(Error("Missing diagnostic " + pattern));
    }
    return;
  }
  if (failure)
    return yield* Effect.fail(
      new Error("Expected compiler diagnostic " + failure),
    );
  return result.success;
});

export const build = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "clickbox-" });
  yield* run(["node", "build.ts", dir]);
  return join(dir, "promise.mjs");
});

export const verifyReplay = Effect.gen(function* () {
  const db = yield* Database;
  const count = globSync("*/*.sql", { cwd: migrations }).length;
  expect(yield* Migrator.inspect(migrations)).toHaveLength(count);
  expect(yield* Migrator.apply(migrations)).toHaveLength(count);
  expect(yield* Migrator.apply(migrations)).toEqual([]);
  expect(
    yield* db.rows(
      "SELECT engine, sorting_key FROM system.tables WHERE database=currentDatabase() AND name='events'",
    ),
  ).toEqual([{ engine: "MergeTree", sorting_key: "workspace_id, id" }]);
  expect(
    yield* db.rows("SELECT toString(id) AS key, name FROM events ORDER BY id"),
  ).toEqual([
    { key: "2", name: "failed" },
    { key: "3", name: "sent" },
    { key: "4", name: "queued" },
    { key: "5", name: "failed" },
    { key: "6", name: "sent" },
    { key: "9007199254740993", name: "delivered" },
  ]);
});

export const checkRejections = (url?: string) =>
  run([...check, "-p", "tsconfig.rejections.json"], url, [
    /insert-type\.sql\(1,1\).*clickbox1.*events.id expects UInt64/,
    /insert-column\.sql\(1,1\).*clickbox1.*Unknown INSERT column events.missing/,
    /arity\.sql\(1,1\).*clickbox1.*NUMBER_OF_ARGUMENTS_DOESNT_MATCH/,
    /nested\.sql\(1,1\).*clickbox1.*ILLEGAL_AGGREGATION/,
    /ungrouped\.sql\(1,1\).*clickbox1.*NOT_AN_AGGREGATE/,
    /conflict\.sql\(1,1\).*clickbox1.*Conflicting parameter key/,
    /duplicate\.sql\(1,1\).*clickbox1.*MULTIPLE_EXPRESSIONS_FOR_ALIAS/,
    /unknown\.sql\(1,1\).*clickbox1.*UNKNOWN_IDENTIFIER/,
    /unsafe\.sql\(1,1\).*clickbox1.*Expected a SELECT/,
    /unsupported\.sql\(1,1\).*clickbox1.*Unsupported ClickHouse type: UInt128/,
  ]);
export const liveOnly = join(root, "compatibility/live-only");

export const checkSql = Effect.fn("Fixture.checkSql")(function* (
  mode: "offline" | "live",
  url: string,
  expectedStatus: 0 | 1,
  ...args: string[]
) {
  const result = yield* Effect.result(
    execute(
      [process.execPath, cli, "check", "--" + mode, "--json", ...args],
      url,
    ),
  );
  const status = result._tag === "Success" ? 0 : result.failure.code;
  const stdout =
    result._tag === "Success" ? result.success.stdout : result.failure.stdout;
  expect(status, stdout).toBe(expectedStatus);
  const report = JSON.parse(stdout ?? "");
  expect(report).toMatchObject({ version: 1, mode });
  return report;
});
