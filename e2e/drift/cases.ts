import { Effect } from "effect";
import { expect } from "@effect/vitest";
import type { Outcome, Project } from "./fixtures.ts";

export type Change = {
  readonly name: string;
  readonly change: "added" | "missing" | "changed";
  readonly before?: string | RegExp | null;
  readonly after?: string | RegExp | null;
};
export type Case = {
  readonly name: string;
  readonly drift: readonly string[];
  readonly diff: readonly Change[];
  readonly accept: Outcome;
  readonly restore: Outcome;
  // Extra checks after a successful restore, such as surviving rows.
  readonly restored?: (project: Project) => Effect.Effect<void, unknown, any>;
  // Extra checks on a refusal path, such as the hint that unblocks it.
  readonly refusal?: (project: Project) => Effect.Effect<void, unknown, any>;
};

const ids = (project: Project, sql: string) => project.rows(sql);

export const cases: readonly Case[] = [
  {
    name: "a trailing column dropped",
    drift: ["ALTER TABLE events DROP COLUMN ts"],
    diff: [
      {
        name: "events",
        change: "changed",
        before: "`ts` DateTime",
        after: /^(?!.*`ts`)/,
      },
    ],
    accept: { args: ["--allow-destructive"], risks: /events\.ts: stored/ },
    restore: { args: [] },
    // The column's values were lost with the drop. Restore brings back the
    // column, and existing rows read its default.
    restored: (project) =>
      Effect.gen(function* () {
        expect(
          yield* ids(
            project,
            "SELECT id, name, n, toUnixTimestamp(ts) AS ts FROM events ORDER BY id",
          ),
        ).toEqual([
          { id: 1, name: "a", n: 10, ts: 0 },
          { id: 2, name: "b", n: 20, ts: 0 },
        ]);
      }),
  },
  {
    name: "a column dropped from the middle",
    drift: ["ALTER TABLE events DROP COLUMN n"],
    diff: [
      {
        name: "events",
        change: "changed",
        before: "`n` UInt32",
        after: /^(?!.*`n`)/,
      },
    ],
    accept: { args: ["--allow-destructive"], risks: /events\.n: stored/ },
    restore: { args: [] },
  },
  {
    name: "a column's type changed",
    drift: ["ALTER TABLE events MODIFY COLUMN n UInt64"],
    diff: [
      {
        name: "events",
        change: "changed",
        before: "`n` UInt32",
        after: "`n` UInt64",
      },
    ],
    accept: { args: [], risks: /events\.n: UInt32 → UInt64/ },
    restore: {
      refused:
        /^events\.n: Type changes require a separate lossless widening or a replacement column/,
    },
  },
  {
    name: "a column's default changed",
    drift: ["ALTER TABLE events MODIFY COLUMN name String DEFAULT 'other'"],
    diff: [
      {
        name: "events",
        change: "changed",
        before: "`name` String DEFAULT 'none'",
        after: "`name` String DEFAULT 'other'",
      },
    ],
    accept: { args: [], risks: /events\.name: changed default/ },
    restore: { args: [], risks: /events\.name: changed default/ },
    restored: (project) =>
      Effect.gen(function* () {
        yield* project.command("INSERT INTO events (id) VALUES (3)");
        expect(
          yield* ids(project, "SELECT id, name FROM events ORDER BY id"),
        ).toEqual([
          { id: 1, name: "a" },
          { id: 2, name: "b" },
          { id: 3, name: "none" },
        ]);
      }),
  },
  {
    name: "a column renamed",
    drift: ["ALTER TABLE events RENAME COLUMN name TO label"],
    diff: [
      {
        name: "events",
        change: "changed",
        before: "`name` String",
        after: "`label` String DEFAULT 'none'",
      },
    ],
    accept: { args: ["--rename", "events.name=label"] },
    restore: { args: ["--rename", "events.label=name"] },
    // Without a hint both commands name the exact flag that resolves the rename.
    refusal: (project) =>
      Effect.gen(function* () {
        expect((yield* project.refused(["schema", "accept"])).error).toBe(
          "events.name: Possible rename. Specify --rename events.name=label or use --no-rename to drop and add.",
        );
        expect((yield* project.refused(["schema", "restore"])).error).toBe(
          "events.label: Possible rename. Specify --rename events.label=name or use --no-rename to drop and add.",
        );
      }),
    restored: (project) =>
      Effect.gen(function* () {
        expect(
          yield* ids(project, "SELECT id, name FROM events ORDER BY id"),
        ).toEqual([
          { id: 1, name: "a" },
          { id: 2, name: "b" },
        ]);
      }),
  },
  {
    name: "a column added",
    drift: [
      "ALTER TABLE events ADD COLUMN extra String",
      "INSERT INTO events (id, extra) VALUES (3, 'x')",
    ],
    diff: [
      {
        name: "events",
        change: "changed",
        before: /^(?!.*`extra`)/,
        after: "`extra` String",
      },
    ],
    accept: { args: [] },
    restore: { args: ["--allow-destructive"], risks: /events\.extra: stored/ },
    restored: (project) =>
      Effect.gen(function* () {
        expect(
          yield* ids(project, "SELECT id, name FROM events ORDER BY id"),
        ).toEqual([
          { id: 1, name: "a" },
          { id: 2, name: "b" },
          { id: 3, name: "none" },
        ]);
      }),
  },
  {
    name: "a table dropped",
    drift: ["DROP VIEW counts", "DROP TABLE totals"],
    diff: [
      { name: "counts", change: "missing", after: null },
      { name: "totals", change: "missing", after: null },
    ],
    accept: {
      args: [
        "--drop-view",
        "counts",
        "--drop-table",
        "totals",
        "--allow-destructive",
      ],
      risks: /totals: all stored rows will be lost/,
    },
    restore: {
      refused:
        /^schema-restore: Missing managed table\. Check for out-of-band renames/,
    },
    // Deleting is never inferred from a missing definition.
    refusal: (project) =>
      Effect.gen(function* () {
        expect(
          (yield* project.refused([
            "schema",
            "accept",
            "--drop-view",
            "counts",
            "--allow-destructive",
          ])).error,
        ).toBe(
          "totals: Refusing automatic table deletion. Specify --rename-table old=new or --drop-table name explicitly.",
        );
      }),
  },
  {
    name: "a table renamed out of band",
    drift: ["RENAME TABLE totals TO totals_old"],
    // The new name is unmanaged, so the diff only reports the missing table.
    diff: [{ name: "totals", change: "missing", after: null }],
    accept: {
      refused:
        /^totals: Refusing automatic table deletion\. Specify --rename-table/,
    },
    restore: {
      refused:
        /^schema-restore: Missing managed table\. Check for out-of-band renames/,
    },
    // Accept cannot prove a live rename. Renaming back clears the drift.
    refusal: (project) =>
      Effect.gen(function* () {
        expect(
          (yield* project.refused([
            "schema",
            "accept",
            "--rename-table",
            "totals=totals_old",
          ])).error,
        ).toMatch(/^schema-accept: Cannot prove the identity of a live rename/);
        yield* project.command("RENAME TABLE totals_old TO totals");
        yield* project.clean();
        expect(
          yield* ids(project, "SELECT id, c FROM totals ORDER BY id"),
        ).toEqual([
          { id: 1, c: 1 },
          { id: 2, c: 1 },
        ]);
      }),
  },
  {
    name: "a table setting changed",
    drift: ["ALTER TABLE events MODIFY SETTING merge_with_ttl_timeout = 3600"],
    diff: [
      {
        name: "events",
        change: "changed",
        before: /index_granularity = 8192;$/,
        after: "merge_with_ttl_timeout = 3600",
      },
    ],
    accept: { args: [] },
    restore: { args: [] },
  },
  {
    name: "a codec and comments changed",
    drift: [
      "ALTER TABLE events MODIFY COLUMN id CODEC(ZSTD(3))",
      "ALTER TABLE events COMMENT COLUMN id 'x'",
      "ALTER TABLE events MODIFY COMMENT 'it''s'",
    ],
    diff: [
      {
        name: "events",
        change: "changed",
        before: /^(?!.*(CODEC|COMMENT))/,
        after: "COMMENT 'it\\'s'",
      },
    ],
    accept: { args: [] },
    restore: { args: [] },
  },
  {
    name: "a TTL added",
    drift: ["ALTER TABLE events MODIFY TTL ts + INTERVAL 1 YEAR"],
    diff: [
      {
        name: "events",
        change: "changed",
        before: /^(?!.*TTL)/,
        after: "TTL ts + toIntervalYear(1)",
      },
    ],
    accept: {
      args: ["--allow-destructive"],
      risks: /events: rows that have expired will be deleted/,
    },
    restore: { args: [] },
  },
  {
    name: "a materialized view dropped",
    drift: ["DROP VIEW counts"],
    diff: [
      {
        name: "counts",
        change: "missing",
        before: "AS SELECT id, count() AS c FROM events GROUP BY id",
        after: null,
      },
    ],
    refusal: (project) =>
      Effect.gen(function* () {
        expect(
          (yield* project.refused(["schema", "accept", "--allow-destructive"]))
            .error,
        ).toBe(
          "counts: Refusing automatic view deletion. Specify --drop-view name explicitly.",
        );
      }),
    accept: {
      args: ["--drop-view", "counts", "--allow-destructive"],
      risks: /counts: new source rows will no longer reach the destination/,
    },
    restore: { args: [] },
    // The view writes again, and the destination kept its earlier results.
    restored: (project) =>
      Effect.gen(function* () {
        yield* project.command("INSERT INTO events (id) VALUES (3)");
        expect(
          yield* ids(project, "SELECT id, c FROM totals ORDER BY id"),
        ).toEqual([
          { id: 1, c: 1 },
          { id: 2, c: 1 },
          { id: 3, c: 1 },
        ]);
      }),
  },
  {
    name: "a materialized view's query changed",
    drift: [
      "ALTER TABLE counts MODIFY QUERY SELECT id, sum(n) AS c FROM events GROUP BY id",
    ],
    diff: [
      {
        name: "counts",
        change: "changed",
        before: "AS SELECT id, count() AS c FROM events GROUP BY id",
        after: "AS SELECT id, sum(n) AS c FROM events GROUP BY id",
      },
    ],
    accept: {
      args: ["--preserve-history"],
      risks: /counts: only rows inserted later use the new query/,
    },
    restore: {
      args: ["--preserve-history", "--allow-destructive"],
      risks: /counts: view replacement/,
    },
    refusal: (project) =>
      Effect.gen(function* () {
        for (const action of ["accept", "restore"])
          expect(
            (yield* project.refused(["schema", action, "--allow-destructive"]))
              .error,
          ).toMatch(
            /^counts: View transformation changed\. .*--preserve-history/,
          );
      }),
    // The recorded transformation is back: new rows are counted, not summed.
    restored: (project) =>
      Effect.gen(function* () {
        yield* project.command("INSERT INTO events (id, n) VALUES (3, 5)");
        expect(
          yield* ids(project, "SELECT id, c FROM totals ORDER BY id"),
        ).toEqual([
          { id: 1, c: 1 },
          { id: 2, c: 1 },
          { id: 3, c: 1 },
        ]);
      }),
  },
  {
    name: "a materialized view's query changed outside the supported subset",
    drift: [
      "ALTER TABLE counts MODIFY QUERY SELECT id, count() AS c FROM events WHERE n > 0 GROUP BY id SETTINGS max_threads = 1",
    ],
    diff: [
      {
        name: "counts",
        change: "changed",
        before: "FROM events GROUP BY id",
        after: "FROM events WHERE n > 0 GROUP BY id",
      },
    ],
    accept: {
      args: ["--preserve-history", "--allow-destructive"],
      refused: /^counts: Unsupported embedded replay\./,
    },
    restore: {
      args: ["--preserve-history", "--allow-destructive"],
      risks: /paused ingestion/,
    },
  },
];
