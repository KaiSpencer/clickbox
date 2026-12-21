import { test, expect } from "vitest";
import { it } from "@effect/vitest";
import { Database } from "@clickbox/core";
import * as Effect from "effect/Effect";
import { InvalidMigration } from "./changes.ts";
import {
  JournalName,
  MigrationJournal,
  journalColumns,
  journalDdl,
} from "./journal.ts";

// Existing servers keep whatever this statement created first. Changing it
// needs a migration path for live journals, not just a new default.
test("adds identity metadata only to new project journals", () => {
  expect(journalDdl("clickbox.migrations", "project")).toBe(
    "CREATE TABLE IF NOT EXISTS clickbox.migrations (project UUID, database_name String DEFAULT currentDatabase(), path String, digest String, attempt String, phase String, recorded_at DateTime64(3) DEFAULT now64(3), checksum_version UInt8 DEFAULT 1, query_id String ALIAS attempt, duration_ms Nullable(UInt64), table_ids String) ENGINE = MergeTree ORDER BY (project,database_name,path,attempt)",
  );
  expect(journalDdl("_clickbox_migrations", "legacy")).toBe(
    "CREATE TABLE IF NOT EXISTS _clickbox_migrations (path String, digest String, attempt String, phase String, recorded_at DateTime64(3) DEFAULT now64(3), checksum_version UInt8 DEFAULT 1, query_id String ALIAS attempt, duration_ms Nullable(UInt64)) ENGINE = MergeTree ORDER BY (path,attempt)",
  );
  expect(journalColumns.project.map(([name]) => name)).toEqual([
    "project",
    "database_name",
    "path",
    "digest",
    "attempt",
    "phase",
    "recorded_at",
    "checksum_version",
    "query_id",
    "duration_ms",
    "table_ids",
  ]);
});

// Answers EXISTS DATABASE from a fixed list and records every command.
const server = (databases: ReadonlyArray<string>) => {
  const commands: string[] = [];
  const db = {
    rows: (sql: string) =>
      Effect.succeed([
        { result: databases.includes(sql.split(" ").at(-1)!) ? 1 : 0 },
      ]),
    command: (sql: string) => Effect.sync(() => void commands.push(sql)),
    append: () => Effect.void,
  };
  return { commands, db };
};
const prepare = (journal: string, databases: ReadonlyArray<string>) => {
  const { commands, db } = server(databases);
  return MigrationJournal.pipe(
    Effect.flatMap((j) => j.prepare),
    Effect.provide(MigrationJournal.clickhouse(crypto.randomUUID())),
    Effect.provideService(Database, db),
    Effect.provideService(JournalName, journal),
    Effect.result,
    Effect.map((result) => ({ result, commands })),
  );
};

it.effect("refuses a configured journal in a missing database", () =>
  Effect.gen(function* () {
    const { result, commands } = yield* prepare("ops.migrations", []);
    expect(commands).toEqual([]);
    expect(result._tag).toBe("Failure");
    const failure = result._tag === "Failure" ? result.failure : undefined;
    expect(failure).toBeInstanceOf(InvalidMigration);
    expect(failure?.message).toBe(
      "ops.migrations: Journal database ops does not exist. Create it before the first apply.",
    );
  }),
);

it.effect("creates only the default journal database", () =>
  Effect.gen(function* () {
    const ops = yield* prepare("ops.migrations", ["ops"]);
    expect(ops.commands).toEqual([journalDdl("ops.migrations", "project")]);
    const fallback = yield* prepare("clickbox.migrations", []);
    expect(fallback.commands).toEqual([
      "CREATE DATABASE IF NOT EXISTS clickbox",
      journalDdl("clickbox.migrations", "project"),
    ]);
  }),
);
