import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { Effect, FileSystem } from "effect";
import { expect } from "vitest";
import { Database } from "@clickbox/core";
import * as Migrator from "@clickbox/migrations";

export const root = import.meta.dirname;
export const migrations = join(root, "migrations");
export const check = [
  join(root, "../node_modules/.bin/tsc"),
  "--runExternalCode",
  "--noEmit",
] as const;

// Never inherit an application database, including when compiling the fixture.
export const run = Effect.fn("Fixture.run")(function* (
  [file, ...args]: readonly [string, ...string[]],
  url?: string,
  failure?: RegExp,
) {
  const result = yield* Effect.result(
    Effect.tryPromise({
      try: (signal) =>
        promisify(execFile)(file, args, {
          cwd: root,
          signal,
          env: { ...process.env, CLICKBOX_URL: url },
        }),
      catch: (error) => error as Error & { stdout?: string; stderr?: string },
    }),
  );
  if (result._tag === "Failure") {
    if (!failure) return yield* Effect.fail(result.failure);
    expect(
      (result.failure.stdout ?? "") + (result.failure.stderr ?? ""),
    ).toMatch(failure);
    return;
  }
  if (failure)
    return yield* Effect.fail(
      new Error("Expected compiler diagnostic " + failure),
    );
});

export const build = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "clickbox-" });
  yield* run(["node", "build.ts", dir]);
  return join(dir, "promise.mjs");
});

export const verifyReplay = Effect.gen(function* () {
  const db = yield* Database;
  expect(yield* Migrator.inspect(migrations)).toHaveLength(2);
  expect(yield* Migrator.apply(migrations)).toHaveLength(2);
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
    { key: "9007199254740993", name: "delivered" },
  ]);
});
