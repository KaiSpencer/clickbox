import { test, expect } from "vitest";
import { journalColumns, journalDdl } from "./journal.ts";

// Existing servers keep whatever this statement created first. Changing it
// needs a migration path for live journals, not just a new default.
test("keeps the project and legacy journal DDL unchanged", () => {
  expect(journalDdl("clickbox.migrations", "project")).toBe(
    "CREATE TABLE IF NOT EXISTS clickbox.migrations (project UUID, database_name String DEFAULT currentDatabase(), path String, digest String, attempt String, phase String, recorded_at DateTime64(3) DEFAULT now64(3), checksum_version UInt8 DEFAULT 1, query_id String ALIAS attempt, duration_ms Nullable(UInt64)) ENGINE = MergeTree ORDER BY (project,database_name,path,attempt)",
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
  ]);
});
