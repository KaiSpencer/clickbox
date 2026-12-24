// Titles, order and descriptions of the published guides. The browser bundle
// uses this for routes and page metadata, so keep it free of Node imports.
type Guide = {
  id: string;
  title: string;
  icon: string;
  group?: string;
  description: string;
};
export const guides = [
  {
    id: "getting-started",
    title: "Quickstart",
    icon: "zap",
    description:
      "Check a ClickHouse query without a database, then import it into TypeScript with inferred types.",
  },
  {
    id: "imports",
    title: "Typed SQL imports",
    icon: "file-code",
    group: "Queries",
    description:
      "Import .sql files into TypeScript with inferred parameter and row types. Set up the compiler, Node loader and bundler.",
  },
  {
    id: "clients",
    title: "Promise & Effect",
    icon: "plug",
    description:
      "Run ClickHouse queries with Promises or Effect. Stream rows, cancel requests and handle errors.",
  },
  {
    id: "inserts",
    title: "Inserts",
    icon: "table-2",
    description: "Write one row or a typed batch of rows to ClickHouse.",
  },
  {
    id: "checks",
    title: "Query checks",
    icon: "list-checks",
    description:
      "Find broken ClickHouse queries offline, against a live database or in CI.",
  },
  {
    id: "ci",
    title: "Pull request report",
    icon: "list-checks",
    description:
      "See what a branch does to your ClickHouse schema and queries before you merge it, without a database.",
  },
  {
    id: "editor",
    title: "Editor support",
    icon: "code",
    description:
      "Completion, hover types and quick fixes for ClickHouse SQL in VS Code and other editors.",
  },
  {
    id: "migrations",
    title: "Migrations",
    icon: "layers",
    group: "Schema",
    description:
      "Manage your ClickHouse schema in SQL. Generate, check, review and apply migrations.",
  },
  {
    id: "dev",
    title: "Local development",
    icon: "server",
    description:
      "Run a local ClickHouse with your tables and seed data. Schema changes apply when you save them.",
  },
  {
    id: "existing-database",
    title: "Existing databases",
    icon: "database",
    description:
      "Bring an existing ClickHouse database under Clickbox migrations without running any DDL.",
  },
  {
    id: "backfills",
    title: "Backfills",
    icon: "history",
    description:
      "Fill ClickHouse materialized views with historical rows in batches you can pause, resume and verify.",
  },
  {
    id: "rebuilds",
    title: "Table rebuilds",
    icon: "table-2",
    description:
      "Change the sorting, primary or partition key of a ClickHouse table that holds rows.",
  },
  {
    id: "drift",
    title: "Schema drift",
    icon: "git-compare-arrows",
    description:
      "Find and fix differences between your migrations and a live ClickHouse database.",
  },
  {
    id: "recovery",
    title: "Recovery",
    icon: "life-buoy",
    description:
      "Continue safely after a failed migration, a lost connection or a long-running statement.",
  },
  {
    id: "testing",
    title: "Testing",
    icon: "flask-conical",
    group: "Quality",
    description:
      "Test materialized views, migrations and backfills with disposable ClickHouse databases.",
  },
  {
    id: "benchmarks",
    title: "Benchmarks",
    icon: "gauge",
    description:
      "Compare ClickHouse query speed and memory between Git revisions, locally or on pull requests.",
  },
  {
    id: "insights",
    title: "Production costs",
    icon: "gauge",
    description:
      "See which of your SQL files cost the most in production, from the ClickHouse query log.",
  },
  {
    id: "agents",
    title: "Coding agents",
    icon: "bot",
    description:
      "Let a coding agent check ClickHouse queries and prepare migrations without giving it write access.",
  },
  {
    id: "cli",
    title: "CLI",
    icon: "terminal",
    group: "Reference",
    description: "Every clickbox command, option, exit code and diagnostic.",
  },
  {
    id: "configuration",
    title: "Configuration",
    icon: "settings",
    description:
      "Environment variables, TypeScript options and the clickbox.config.ts file.",
  },
  {
    id: "types",
    title: "ClickHouse types",
    icon: "braces",
    description: "How each ClickHouse type maps to TypeScript.",
  },
  {
    id: "native-sql",
    title: "SQL analysis",
    icon: "scan-search",
    description:
      "What Clickbox can infer from ClickHouse SQL, and how to handle dynamic queries.",
  },
  {
    id: "migration-reference",
    title: "Migration reference",
    icon: "book-open",
    description:
      "SQL that migrations support, ClickHouse Cloud behaviour and what the journal records.",
  },
] as const satisfies readonly Guide[];

export type GuideId = (typeof guides)[number]["id"];
export const guideIds = guides.map((guide) => guide.id);

export const slug = (heading: string) =>
  heading
    .toLowerCase()
    .replace(/[^\w -]/g, "")
    .replaceAll(" ", "-");
