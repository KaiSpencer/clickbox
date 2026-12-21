import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { proxy } from "./proxy.ts";
import { createUsers, role, serverTests } from "./server.ts";
import { layouts, type JournalLayout } from "./journals/layouts.ts";
import {
  columns,
  copyJob,
  journalEvents,
  journalProject,
  tables,
  type JournalProject,
} from "./journals/project.ts";

// Replaces generated identifiers and server names, so the results of the same
// commands on different journals compare equal.
const normalize = (value: unknown, names: Record<string, string>): unknown =>
  JSON.parse(JSON.stringify(value), (_key, field: unknown) => {
    if (typeof field !== "string") return field;
    let text = field;
    for (const [name, placeholder] of Object.entries(names))
      text = text.replaceAll(name, placeholder);
    return text
      .replace(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,
        "<uuid>",
      )
      .replace(/\b\d{14}_(adopt|accept_drift)\b/g, "<time>_$1")
      .replace(/\b[0-9a-f]{16,}\b/g, "<hex>");
  });

// Live schema and row counts of a test database, for comparison across runs.
const liveState = (project: JournalProject, db = project.name) =>
  Effect.gen(function* () {
    const state: Record<string, unknown> = {};
    for (const table of yield* tables(project.operator, db)) {
      if (table === "_clickbox_migrations") continue;
      const [count] = yield* project.operator.rows<{ n: string }>(
        "SELECT toString(count()) AS n FROM " + db + "." + table,
      );
      state[table] = {
        columns: yield* columns(project.operator, db + "." + table),
        rows: count!.n,
      };
    }
    return state;
  });

// Every CLI step Clickbox supports for the layout's kind of project, run on a
// journal created with that layout before Clickbox first uses it. Returns the
// normalized CLI results and the final live state.
const lifecycle = (layout: JournalLayout) =>
  Effect.gen(function* () {
    // By default ClickHouse drops unknown JSONEachRow fields. Turn that off,
    // so an append with a column the journal lacks fails as it does on
    // servers configured this way.
    const project = yield* journalProject({
      kind: layout.kind,
      settings: { input_format_skip_unknown_fields: "0" },
    });
    const { operator, journal, backfills, ok, fails, run } = project;
    const owned = layout.kind === "project" ? [journal, backfills] : [journal];
    if (layout.kind === "project")
      yield* operator.command("CREATE DATABASE IF NOT EXISTS clickbox");
    for (const table of owned) yield* operator.command(layout.create(table));
    const created = yield* Effect.forEach(owned, (t) => columns(operator, t));
    const names: Record<string, string> = {
      [project.dir]: "<dir>",
      [journal]: "<journal>",
      [project.name]: "<db>",
    };
    const results: Array<readonly [string, unknown]> = [];
    const record = <A extends object>(label: string, result: A) => {
      results.push([label, normalize(result, names)]);
      return result;
    };

    yield* project.migration(
      "create_events",
      "CREATE TABLE events (id UInt32) ENGINE=MergeTree ORDER BY id",
    );
    yield* project.migration("seed", "INSERT INTO events VALUES (1),(2),(3)");
    record("plan", yield* ok(["migrate", "plan"]));
    expect(
      record("apply", yield* ok(["migrate", "apply"])).applied,
    ).toHaveLength(2);
    expect(record("apply again", yield* ok(["migrate", "apply"]))).toEqual({
      applied: [],
    });

    // A rejected statement is recorded as failed and retried with the same files.
    yield* project.migration(
      "create_copies",
      "CREATE TABLE copies (id UInt32) ENGINE=MergeTree ORDER BY id",
    );
    if (createUsers) {
      const deployer = yield* role(project.url, [
        "SELECT ON " + project.name + ".*",
        "SELECT, INSERT, CREATE TABLE ON " + journal,
        ...(layout.kind === "project" ? ["CREATE DATABASE ON clickbox.*"] : []),
      ]);
      record(
        "rejected",
        yield* fails(
          ["migrate", "apply"],
          /Grant the required permission.*CREATE TABLE ON \w+\.copies/,
          deployer.url,
        ),
      );
      const status = record("status", yield* ok(["migrate", "status"]));
      expect(status.statements.at(-1)).toMatchObject({
        state: "pending",
        rejected: true,
      });
    }
    expect(record("retry", yield* ok(["migrate", "apply"])).applied).toEqual([
      expect.stringMatching(/_create_copies\//),
    ]);

    // A lost acknowledgement blocks the next apply until resolve proves the DDL.
    yield* project.migration(
      "add_country",
      "ALTER TABLE events ADD COLUMN country String",
    );
    const faulty = yield* proxy(project.url, {
      rules: [
        { match: /ALTER TABLE events ADD COLUMN/, fault: "loseResponse" },
      ],
    });
    const lost = record(
      "lost",
      yield* fails(["migrate", "apply"], /Unknown outcome/, faulty.url),
    );
    expect(
      faulty.sent(/ALTER TABLE events/).map((seen) => seen.outcome),
    ).toEqual(["lost"]);
    const attempt = /attempt ([0-9a-f-]{36})/.exec(lost.error)![1]!;
    expect(record("blocked", yield* ok(["migrate", "status"]))).toMatchObject({
      blocked: true,
      attempt,
    });
    yield* fails(["migrate", "apply"], /Unknown outcome/);
    record("resolve", yield* ok(["migrate", "resolve", attempt]));
    expect(record("resolved", yield* ok(["migrate", "apply"]))).toEqual({
      applied: [],
    });
    record("diff", yield* ok(["schema", "diff"]));

    yield* copyJob(project);
    if (layout.kind === "legacy") {
      // Legacy projects have no UUID. These commands refuse to run on them.
      record(
        "accept",
        yield* fails(["schema", "accept"], /Initialize a project/),
      );
      record(
        "adopt",
        yield* fails(["migrate", "adopt", "--apply"], /project ID/),
      );
      record(
        "backfill",
        yield* fails(
          ["backfill", "run", "copy", "--ingestion-paused"],
          /project UUID is required/,
        ),
      );
    } else {
      // Accept an out-of-band column as a forward migration on this target.
      yield* operator.command(
        "ALTER TABLE " + project.name + ".events ADD COLUMN note String",
      );
      const drifted = yield* run(["schema", "diff"]);
      expect(drifted.code).toBe(1);
      record("drift", drifted.out);
      const preview = record("preview", yield* ok(["schema", "accept"]));
      expect(preview.confirmation).toEqual(expect.any(String));
      record(
        "accepted",
        yield* ok(["schema", "accept", "--confirm", preview.confirmation]),
      );
      expect(record("clean", yield* ok(["schema", "diff"]))).toEqual({
        changes: [],
      });

      // A backfill that stops after one batch, then resumes and verifies.
      expect(
        record(
          "batch",
          yield* ok([
            "backfill",
            "run",
            "copy",
            "--ingestion-paused",
            "--batches",
            "1",
          ]),
        ),
      ).toMatchObject({ completed: 1 });
      expect(
        record(
          "resume",
          yield* ok(["backfill", "resume", "copy", "--ingestion-paused"]),
        ),
      ).toMatchObject({ completed: 2, state: "verified" });
      expect(
        record("job", yield* ok(["backfill", "status", "copy"])),
      ).toMatchObject({ state: "verified" });

      // Adopt a second database into another project on the same journal.
      const other = yield* journalProject({
        kind: "project",
        journal,
        settings: { input_format_skip_unknown_fields: "0" },
      });
      names[other.dir] = "<other dir>";
      names[other.name] = "<other db>";
      yield* operator.command(
        "CREATE TABLE " +
          other.name +
          ".orders (id UInt64, total UInt32) ENGINE=MergeTree ORDER BY id",
      );
      yield* operator.command(
        "INSERT INTO " + other.name + ".orders VALUES (1, 10), (2, 20)",
      );
      const exported = record("export", yield* other.ok(["migrate", "adopt"]));
      expect(exported.objects).toEqual(["orders"]);
      record("adopted", yield* other.ok(["migrate", "adopt", "--apply"]));
      expect(
        record("adopted status", yield* other.ok(["migrate", "status"])),
      ).toMatchObject({ applied: 1, pending: 0 });
      record("other state", yield* liveState(other));
    }
    record("final status", yield* ok(["migrate", "status"]));
    record("final plan", yield* ok(["migrate", "plan"]));

    // Clickbox never alters a journal it did not create.
    expect(yield* Effect.forEach(owned, (t) => columns(operator, t))).toEqual(
      created,
    );
    // Durations appear only where the layout has the column.
    const events = yield* journalEvents(project);
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) {
      const timed =
        layout.timing &&
        ["succeeded", "failed", "unknown"].includes(event.phase);
      expect(event.duration !== null, JSON.stringify(event)).toBe(timed);
      if (layout.timing)
        expect(event).toMatchObject({
          query_id: event.attempt,
          checksum_version: 1,
        });
    }
    return { results, state: yield* liveState(project) };
  });

// Clickbox supports every layout a published release created and runs the
// same commands on older ones. Each kind runs its layouts side by side, then
// compares them with the current layout.
serverTests("Journal layouts", (it) => {
  for (const kind of ["project", "legacy"] as const)
    it.effect(
      kind + " journals give the same results on every layout",
      () =>
        Effect.gen(function* () {
          const selected = layouts.filter((l) => l.kind === kind);
          const outcomes = yield* Effect.forEach(selected, lifecycle, {
            concurrency: "unbounded",
          });
          const [current, ...older] = outcomes;
          expect(current!.state).toMatchObject({
            events: {
              rows: "3",
              columns: expect.arrayContaining(["country String"]),
            },
            copies: { rows: kind === "project" ? "3" : "0" },
          });
          for (const [i, outcome] of older.entries()) {
            const name = selected[i + 1]!.name;
            expect(outcome.results, name).toEqual(current!.results);
            expect(outcome.state, name).toEqual(current!.state);
          }
        }),
      120_000,
    );
});
