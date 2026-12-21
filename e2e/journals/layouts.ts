import { journalDdl, journalOrder } from "@clickbox/migrations/journal";

// Every journal layout a Clickbox build has created. A journal keeps the
// columns it was created with, because prepare runs CREATE TABLE IF NOT EXISTS
// and never alters it. This file is the only place historical DDL is written.
export type JournalLayout = {
  readonly name: string;
  // Project journals are shared tables keyed by project UUID and database, such
  // as clickbox.migrations. The backfill journal uses the same layout. Legacy
  // projects have no UUID and keep _clickbox_migrations in the target database.
  readonly kind: "project" | "legacy";
  // A published release created this layout, so Clickbox supports it. A
  // best-effort layout only came from unpublished builds. The tests exercise
  // the fallback for it, but the docs promise nothing.
  readonly support: "published" | "best-effort";
  // The commit whose code created the table, "journalDdl" for the current
  // layouts, or "observed" for a table seen on a server.
  readonly source: string;
  // Whether the layout has duration_ms. Without it, appends omit the timing.
  readonly timing: boolean;
  // The CREATE TABLE statement for a journal with this name.
  readonly create: (table: string) => string;
};

export const layouts: ReadonlyArray<JournalLayout> = [
  {
    name: "project (11 columns)",
    kind: "project",
    support: "published",
    source: "journalDdl",
    timing: true,
    create: (table) => journalDdl(table, "project"),
  },
  {
    name: "project (10 columns)",
    kind: "project",
    support: "published",
    source: "284c914",
    timing: true,
    create: (table) =>
      journalDdl(table, "project").replace(", table_ids String", ""),
  },
  {
    name: "legacy (8 columns)",
    kind: "legacy",
    support: "published",
    source: "journalDdl",
    timing: true,
    create: (table) => journalDdl(table, "legacy"),
  },
  {
    // Seen on a shared test server. The build that created it never reached
    // main, so its sorting key is unknown. Use the current project key.
    name: "project (6 columns)",
    kind: "project",
    support: "best-effort",
    source: "observed",
    timing: false,
    create: (table) =>
      "CREATE TABLE " +
      table +
      " (project UUID, database_name String DEFAULT currentDatabase(), path String, digest String, attempt String, phase String) ENGINE = MergeTree ORDER BY (" +
      journalOrder.project.join(",") +
      ")",
  },
  {
    // packages/migrations/src/journal.ts in afeaa52 ("Impl poc initial").
    name: "legacy (4 columns)",
    kind: "legacy",
    support: "best-effort",
    source: "afeaa52",
    timing: false,
    create: (table) =>
      "CREATE TABLE IF NOT EXISTS " +
      table +
      " (path String, digest String, attempt String, phase String) ENGINE = MergeTree ORDER BY (path,attempt)",
  },
];

export const layout = (name: string) => {
  const found = layouts.find((entry) => entry.name === name);
  if (!found) throw new Error("Unknown journal layout " + name);
  return found;
};
