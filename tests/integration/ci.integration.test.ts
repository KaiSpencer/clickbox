import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect } from "effect";
import { dirname, join } from "node:path";
import {
  cli,
  first,
  second,
  projectId,
  events,
  totals,
  repository,
  mapper,
  job,
  unknownRun,
  kinds,
} from "./ci-fixture.ts";
import { Database } from "../../packages/core/src/index.ts";
import { capture } from "./process.ts";
import { requestCounter } from "./request-counter.ts";

it.live("only reports a missing backfill where rows are left behind", () =>
  Effect.gen(function* () {
    // The base branch squashed an earlier pull request that this one builds on.
    const stacked = yield* repository({ [first]: events });
    yield* stacked.commit({ [second]: totals });
    yield* stacked.git("checkout", "-q", "main");
    yield* stacked.commit({ "README.md": "Other work" });
    yield* stacked.commit({ [second]: totals });
    yield* stacked.git("checkout", "-q", "feature");
    yield* stacked.commit({
      "migrations/20260103000000_archive/migration.sql": `CREATE TABLE archive (day Date, n UInt64) ENGINE = MergeTree ORDER BY day;
CREATE MATERIALIZED VIEW archiver TO archive AS SELECT day, n FROM totals;`,
    });
    const { reviews } = yield* stacked.report(1, "--fail-on", "backfill");
    expect(kinds(reviews)).toEqual([["backfill", "archiver"]]);

    // The view already passes on the rows of its table.
    const altered = yield* repository({
      [first]: `${events}
${totals}
CREATE TABLE copies (day Date, note String) ENGINE = MergeTree ORDER BY day;
CREATE MATERIALIZED VIEW daily TO totals AS SELECT day, count() AS n FROM events GROUP BY day;`,
    });
    yield* altered.commit({
      [second]:
        "ALTER TABLE daily MODIFY QUERY SELECT day, count() AS n FROM events WHERE size > 1 GROUP BY day;",
    });
    const same = yield* altered.report(0, "--fail-on", "backfill");
    expect(kinds(same.reviews)).toEqual([["deploy", "daily"]]);
    // Replacing it with a new view is no different while writers wait.
    const daily = (rest: string) =>
      `CREATE MATERIALIZED VIEW daily TO totals AS SELECT day, count() AS n FROM events ${rest}GROUP BY day;`;
    yield* altered.commit({
      [second]: "DROP VIEW daily;\n" + daily("WHERE size > 1 "),
    });
    const replaced = yield* altered.report(0, "--fail-on", "backfill");
    expect(kinds(replaced.reviews)).toEqual([["deploy", "daily"]]);
    // Unless its table loses the older results, or rows arrive in between.
    for (const between of [
      "DROP TABLE totals;\n" + totals,
      "INSERT INTO events (id) VALUES (1);",
    ]) {
      yield* altered.commit({
        [second]: ["DROP VIEW daily;", between, daily("")].join("\n"),
      });
      const lost = yield* altered.report(1, "--fail-on", "backfill");
      expect(kinds(lost.reviews)).toContainEqual(["backfill", "daily"]);
    }
    // Another view for the same tables adds something else.
    yield* altered.commit({
      [second]: daily("").replace("VIEW daily", "VIEW extra"),
    });
    const extra = yield* altered.report(1, "--fail-on", "backfill");
    expect(kinds(extra.reviews)).toEqual([["backfill", "extra"]]);
    // Another source has rows that the view never saw.
    yield* altered.commit({
      [second]:
        "ALTER TABLE daily MODIFY QUERY SELECT day, count() AS n FROM copies GROUP BY day;",
    });
    const other = yield* altered.report(1, "--fail-on", "backfill");
    expect(kinds(other.reviews)).toContainEqual(["backfill", "daily"]);
    // Creating a table again does not remove its rows.
    yield* altered.commit({
      [second]: `${events.replace("TABLE", "TABLE IF NOT EXISTS")}
CREATE MATERIALIZED VIEW again TO totals AS SELECT day, count() AS n FROM events GROUP BY day;`,
    });
    const again = yield* altered.report(1, "--fail-on", "backfill");
    expect(kinds(again.reviews)).toContainEqual(["backfill", "again"]);
    // The same holds when the base branch has a migration to repair.
    yield* altered.git("checkout", "-q", "main");
    yield* altered.commit({ [second]: "ALTER TABLE (" });
    yield* altered.git("checkout", "-q", "-b", "repair");
    yield* altered.commit({
      [second]: `ALTER TABLE daily MODIFY QUERY SELECT day, count() AS n FROM events WHERE size > 1 GROUP BY day;
CREATE TABLE fresh (day Date, n UInt64) ENGINE = MergeTree ORDER BY day;
CREATE MATERIALIZED VIEW empty TO totals AS SELECT day, n FROM fresh;`,
    });
    yield* altered.report(0, "--fail-on", "backfill");
    yield* altered.commit({
      [second]:
        "CREATE MATERIALIZED VIEW more TO totals AS SELECT day, count() AS n FROM copies GROUP BY day;",
    });
    const repair = yield* altered.report(1, "--fail-on", "backfill");
    expect(kinds(repair.reviews)).toEqual([["backfill", "more"]]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("reports what a committed migration changes", () =>
  Effect.gen(function* () {
    const { commit, report, git, base } = yield* repository();
    yield* commit({
      "migrations/20260102000000_change/migration.sql": `ALTER TABLE events MODIFY COLUMN size UInt64;
ALTER TABLE events DROP COLUMN note;
CREATE TABLE copies (id UInt64) ENGINE = MergeTree ORDER BY id;
CREATE TABLE later (id UInt64) ENGINE = MergeTree ORDER BY id;
CREATE MATERIALIZED VIEW daily TO totals AS SELECT day, count() AS n FROM events GROUP BY day;
CREATE MATERIALIZED VIEW fresh TO later AS SELECT id FROM copies;`,
      "queries/added.sql": "SELECT id FROM copies",
    });
    const result = yield* report(1);
    expect(result.base).toBe(base);
    expect(result.problems).toEqual([
      {
        kind: "query",
        subject: "queries/note.sql",
        message: "is not valid.",
        details: ["UNKNOWN_IDENTIFIER"],
      },
    ]);
    expect(kinds(result.reviews)).toEqual([
      ["contract", "queries/read.sql"],
      ["rewrite", "events.size"],
      ["data-loss", "events.note"],
      // The source of "fresh" is new, so it has no older rows.
      ["backfill", "daily"],
    ]);
    expect(result.reviews[0]?.details).toEqual([
      "column size UInt32 (number) → UInt64 (bigint)",
    ]);
    expect(result.reviews.at(-1)?.message).toContain("No usable backfill");
    expect(result.queries).toEqual({
      checked: 3,
      added: 1,
      removed: 0,
      changed: 1,
    });
    expect(result.unchecked).toEqual([]);
    expect(yield* git("status", "--porcelain")).toBe("");

    yield* commit({
      "queries/note.sql": "SELECT day FROM events",
      // Neither of these fills the view.
      "backfills/broken/backfill.json":
        '{"source":"events","destination":"totals"}',
      ...job("elsewhere", "later"),
      ...job("blocked", "events", "20260102000000_missing"),
      ...job("stale", "events", "20260102000000_change", "missing"),
    });
    const fixed = yield* report(1, "--fail-on", "backfill");
    expect(fixed.problems).toEqual([]);
    expect(kinds(fixed.reviews)).toContainEqual(["backfill", "daily"]);
    const gated = "migrations/20260103000000_gated/";
    yield* commit({
      [gated + "migration.sql"]: "ALTER TABLE totals ADD COLUMN more UInt32;",
      [gated + "requires.json"]: '{"backfill":"history"}',
    });
    expect((yield* report(1)).problems).toMatchObject([
      {
        kind: "migration",
        subject: "20260103000000_gated",
        message: expect.stringContaining("history, which cannot run"),
      },
    ]);
    yield* commit(job("history", "events"));
    const covered = yield* report(0, "--fail-on", "backfill");
    expect(covered.reviews.at(-1)).toMatchObject({
      kind: "deploy",
      subject: "daily",
      message: expect.stringContaining("backfill job history"),
    });
    yield* report(0, "--fail-on", "view");
    yield* report(1, "--fail-on", "view,data-loss");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("separates problems that the base commit already has", () =>
  Effect.gen(function* () {
    const { commit, report, run } = yield* repository({
      [first]: events,
      "queries/old.sql": "SELECT missing FROM events",
      "queries/fixed.sql": "SELECT missing FROM events",
      "queries/other.sql": "SELECT missing FROM events",
      "queries/dropped.sql": "SELECT missing FROM totals",
      [second]: totals,
      "queries/worse.sql": "SELECT missing FROM events",
    });
    yield* commit({
      "queries/fixed.sql": "SELECT id FROM events",
      "queries/new.sql": "SELECT\n  )",
      "queries/worse.sql": "SELECT )",
      "queries/other.sql": "SELECT unrelated FROM events",
      "migrations/20260103000000_drop/migration.sql": "DROP TABLE totals;",
    });
    const { problems } = yield* report(1);
    expect(problems).toMatchObject([
      // Its table is gone, which is another error than before.
      { subject: "queries/dropped.sql" },
      { subject: "queries/new.sql", details: [expect.stringMatching(/^2:3 /)] },
      { subject: "queries/old.sql", existing: true },
      { subject: "queries/other.sql" },
      { subject: "queries/worse.sql" },
    ]);
    expect(problems.filter((p) => p.existing)).toHaveLength(1);
    const text = (yield* run(["--base", "main"])).stdout;
    expect(text).toContain("queries/new.sql");
    expect(text.indexOf("queries/new.sql")).toBeLessThan(
      text.indexOf("Already broken before this change"),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("ignores work that reached main after the branch started", () =>
  Effect.gen(function* () {
    const { commit, report, git, base } = yield* repository();
    yield* commit({ "README.md": "Hello" });
    yield* git("checkout", "-q", "main");
    yield* commit({
      "migrations/20260103000000_later/migration.sql":
        "ALTER TABLE events DROP COLUMN note;",
    });
    yield* git("checkout", "-q", "feature");
    expect(yield* report(0)).toMatchObject({
      base,
      problems: [],
      reviews: [],
      schema: [],
      queries: { checked: 2, changed: 0 },
    });
    // Deploying this after main's migration would fail.
    yield* commit({
      "migrations/20260102000000_early/migration.sql":
        "ALTER TABLE events ADD COLUMN region String;",
    });
    const early = yield* report(1);
    expect(kinds(early.problems)).toEqual([
      ["history", "20260102000000_early"],
    ]);
    expect(early.schema).toEqual([{ name: "events", status: "changed" }]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("rejects edited, invalid and missing migrations", () =>
  Effect.gen(function* () {
    const { commit, report, write } = yield* repository();
    yield* write({ [first]: events.replace("String", "String DEFAULT 'x'") });
    const edited = yield* report(1);
    expect(kinds(edited.problems)).toEqual([
      ["history", "20260101000000_initial"],
    ]);
    // Saved definitions without their migration.
    yield* commit({
      [first]: events + "\n" + totals,
      "schema/events.sql": events.replace("note", "text"),
      "schema/totals.sql": totals,
    });
    const missing = yield* report(1);
    expect(missing.problems).toMatchObject([
      {
        kind: "migration",
        details: [expect.stringContaining("differs from migration history")],
      },
    ]);
    // An invalid schema is one problem, not a failure of every later part.
    yield* write({
      "migrations/20260102000000_bad/migration.sql":
        "ALTER TABLE absent DROP COLUMN note;",
    });
    const invalid = yield* report(1);
    expect(invalid.problems.map((p) => p.kind)).toEqual(["migration"]);
    expect(invalid.unchecked).toMatchObject([
      { part: "Queries", failed: false },
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "treats readable migrations as deployed although they do not replay",
  () =>
    Effect.gen(function* () {
      const { commit, report } = yield* repository({
        [first]: "ALTER TABLE absent DROP COLUMN note;",
        "queries/read.sql": "SELECT id FROM events",
      });
      yield* commit({ [first]: events });
      const result = yield* report(1);
      // It cannot know whether a database ran the invalid migration.
      expect(result.problems.map((p) => p.kind)).toEqual(["history"]);
      expect(result.unchecked).toMatchObject([
        { part: "Comparison with the base commit", failed: false },
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("supports first migrations, saved schemas and nested projects", () =>
  Effect.gen(function* () {
    const empty = yield* repository({ "README.md": "Hello" }, "apps/api");
    yield* empty.fs.remove(join(empty.project, "migrations"), {
      recursive: true,
    });
    yield* empty.commit({});
    yield* empty.git("branch", "-f", "main");
    yield* empty.commit({
      "migrations/.clickbox.json": projectId,
      [first]: events,
      "queries/read.sql": "SELECT id FROM events",
      // Another project in the same repository.
      "../web/queries/other.sql": "SELECT nothing FROM nowhere",
    });
    const initial = yield* empty.report(0);
    expect(initial).toMatchObject({
      problems: [],
      schema: [{ name: "events", status: "added" }],
      queries: { checked: 1, added: 1 },
      unchecked: [],
    });

    const saved = yield* repository({
      "schema/events.sql": events,
      "queries/read.sql": "SELECT id FROM events",
    });
    yield* saved.fs.remove(join(saved.project, "migrations"), {
      recursive: true,
    });
    yield* saved.commit({});
    yield* saved.git("branch", "-f", "main");
    yield* saved.commit({
      "schema/events.sql": events.replace("UInt32", "UInt64"),
    });
    const changed = yield* saved.report(0);
    expect(kinds(changed.reviews)).toEqual([["contract", "queries/read.sql"]]);
    expect(changed.unchecked).toMatchObject([
      { part: "Migration review", failed: false },
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("finds the base of a pull request and writes the job summary", () =>
  Effect.gen(function* () {
    const { commit, run, git, base, root, fs } = yield* repository();
    const head = yield* commit({
      "queries/read.sql": "SELECT day FROM events",
    });
    const event = join(root, ".git", "event.json");
    const summary = join(root, ".git", "summary.md");
    yield* fs.writeFileString(
      event,
      JSON.stringify({
        pull_request: {
          number: 1,
          base: { ref: "main", sha: base },
          head: { sha: head, repo: null },
        },
      }),
    );
    const env = {
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: event,
      GITHUB_STEP_SUMMARY: summary,
    };
    const result = yield* run([], env);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("**Changed types:** `queries/read.sql`");
    expect(yield* fs.readFileString(summary)).toBe(result.stdout);

    // A merge commit made from a newer base than the event names.
    yield* git("checkout", "-q", "main");
    const newer = yield* commit({
      "queries/note.sql": "SELECT id FROM events",
    });
    yield* git("merge", "-q", "--no-ff", "-m", "Merge PR", "feature");
    const merged = JSON.parse((yield* run(["--json"], env)).stdout);
    expect(merged.base).toBe(newer);
    expect(kinds(merged.reviews)).toEqual([["contract", "queries/read.sql"]]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("notices removed, moved and conflicting migrations", () =>
  Effect.gen(function* () {
    const { commit, report, git, fs, project } = yield* repository({
      [first]: events,
      "schema/events.sql": events,
      "queries/read.sql": "SELECT size FROM events",
    });
    // The check of the saved definitions leaves nothing behind.
    yield* report(0);
    expect(yield* fs.exists(join(project, ".clickbox"))).toBe(false);
    // Identical saved definitions do not make up for the history.
    yield* fs.remove(join(project, "migrations"), { recursive: true });
    const removed = yield* report(1);
    expect(kinds(removed.problems)).toEqual([
      ["history", "20260101000000_initial"],
    ]);
    yield* git("checkout", "-q", "--", ".");

    // Moving the directory is fine. Editing a migration on the way is not.
    const moved = { "tsconfig.json": mapper({ migrations: "db/changes" }) };
    yield* fs.makeDirectory(join(project, "db"));
    yield* git("mv", "migrations", "db/changes");
    yield* git("mv", "schema", "db/schema");
    yield* commit(moved);
    expect(yield* report(0)).toMatchObject({
      problems: [],
      schema: [],
      queries: { checked: 1, added: 0 },
      unchecked: [],
    });
    const wider = events.replace("size UInt32", "size UInt64");
    yield* commit({
      "db/changes/20260101000000_initial/migration.sql": wider,
      "db/schema/events.sql": wider,
    });
    const edited = yield* report(1);
    expect(kinds(edited.problems)).toEqual([
      ["history", "20260101000000_initial"],
    ]);
    expect(kinds(edited.reviews)).toEqual([["contract", "queries/read.sql"]]);
    // Another ID does not hide any of that.
    yield* commit({
      "db/changes/.clickbox.json": projectId.replaceAll("1", "2"),
    });
    expect(kinds((yield* report(1)).problems)).toEqual([
      ["history", "20260101000000_initial"],
      ["history", ".clickbox.json"],
    ]);
    // Older projects have no ID to recognize. The new place is not empty.
    yield* git("checkout", "-q", "main");
    yield* git("rm", "-q", "migrations/.clickbox.json");
    yield* commit({ "db/changes/README.md": "Changes" });
    yield* git("checkout", "-q", "-b", "legacy");
    yield* git(
      "mv",
      "migrations/20260101000000_initial",
      "db/changes/20260101000000_initial",
    );
    yield* git("mv", "schema", "db/schema");
    yield* commit(moved);
    expect(yield* report(0)).toMatchObject({ problems: [], schema: [] });
    // Renaming a migration on the way removes the one that databases ran.
    yield* git(
      "mv",
      "db/changes/20260101000000_initial",
      "db/changes/20260101000000_other",
    );
    yield* commit({});
    expect(kinds((yield* report(1)).problems)).toEqual([
      ["history", "20260101000000_initial"],
    ]);

    // Both branches added the same directory.
    yield* git("checkout", "-q", "main");
    yield* git("checkout", "-q", "-b", "other");
    const add = (column: string) => ({
      [second]: `ALTER TABLE events ADD COLUMN ${column} String;`,
      "schema/events.sql": events.replace(")", `, ${column} String)`),
    });
    yield* commit(add("a"));
    yield* git("checkout", "-q", "main");
    yield* commit(add("b"));
    yield* git("checkout", "-q", "other");
    const conflict = yield* report(1);
    expect(conflict.problems).toMatchObject([
      { kind: "history", message: expect.stringContaining("different") },
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("compares the schema when the queries cannot be found", () =>
  Effect.gen(function* () {
    const { commit, report } = yield* repository();
    yield* commit({
      "migrations/20260102000000_add/migration.sql":
        "ALTER TABLE events ADD COLUMN region String;",
      "tsconfig.json": mapper({}, { files: ["queries/absent.sql"] }),
    });
    expect(yield* report(2)).toMatchObject({
      schema: [{ name: "events", status: "changed" }],
      unchecked: [{ part: "Queries", failed: true }],
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("follows rows through renames, seeds and new tables", () =>
  Effect.gen(function* () {
    const { commit, report } = yield* repository();
    const copy = (name: string, source: string) =>
      `CREATE TABLE ${name}_rows (id UInt32) ENGINE = MergeTree ORDER BY id;
CREATE MATERIALIZED VIEW ${name} TO ${name}_rows AS SELECT id FROM ${source};`;
    yield* commit({
      "migrations/20260102000000_views/migration.sql": `RENAME TABLE events TO archived;
CREATE TABLE events (id UInt32) ENGINE = MergeTree ORDER BY id;
${copy("renamed", "archived")}
${copy("empty", "events")}
CREATE TABLE seeded (id UInt32) ENGINE = MergeTree ORDER BY id;
INSERT INTO seeded VALUES (1);
${copy("seeds", "seeded")}
CREATE TABLE raw (id UInt32) ENGINE = MergeTree ORDER BY id;
${copy("stage", "raw")}
INSERT INTO raw VALUES (1);
${copy("final", "stage_rows")}
INSERT INTO raw VALUES (2);
${copy("last", "final_rows")}`,
      "queries/read.sql": "SELECT id FROM events",
      "queries/note.sql": "SELECT note FROM archived",
    });
    const result = yield* report(1, "--fail-on", "backfill");
    expect(result.problems).toEqual([]);
    expect(kinds(result.reviews.filter((r) => r.kind === "backfill"))).toEqual([
      ["backfill", "renamed"],
      ["backfill", "seeds"],
      // The view before it already passed a row on.
      ["backfill", "final"],
      ["backfill", "last"],
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("follows tables that a migration swaps", () =>
  Effect.gen(function* () {
    const daily =
      "CREATE MATERIALIZED VIEW daily TO totals AS SELECT day, count() AS n FROM events GROUP BY day;";
    const like = (name: string, sql: string, key: string) =>
      sql.replace(/TABLE \w+/, "TABLE " + name).replace(/;$/, key + ";");
    const third = "migrations/20260103000000_swap/";
    const wait = (name: string) => ({
      [third + "requires.json"]: JSON.stringify({ backfill: name }),
    });
    const copy = {
      "backfills/copy/backfill.json": JSON.stringify({
        version: 2,
        source: "events",
        destination: "rebuilt",
        requires: "20260102000000_second",
        range: { column: "id", type: "UInt64", from: 0, to: 10 },
        strategy: "range",
        batchSize: 5,
      }),
      "backfills/copy/backfill.sql":
        "INSERT INTO rebuilt (id, day, size, note) SELECT id, day, size, note FROM events WHERE id >= {from:UInt64} AND id < {to:UInt64}",
      "backfills/copy/verify.sql":
        "SELECT count() >= 0 AND {from:UInt64} < {to:UInt64} AS ok FROM rebuilt",
    };
    const swap = "EXCHANGE TABLES events AND rebuilt;\n";
    const recreate =
      "DROP VIEW daily;\n" + swap + "RENAME TABLE rebuilt TO old;\n" + daily;
    const rebuilt = like("rebuilt", events, "").replace(
      "ORDER BY",
      "PARTITION BY id % 4 ORDER BY",
    );
    const other = like("other", totals, "");
    const intoOther = Object.fromEntries(
      Object.entries(job("history", "events", "20260102000000_second")).map(
        ([path, text]) => [path, text.replace("totals", "other")],
      ),
    );
    const missing = [["backfill", "daily"]];
    // What the base branch has, what the branch adds, the missing backfills and
    // the problems.
    const cases: [
      base: Record<string, string>,
      branch: Record<string, string>,
      backfills: string[][],
      problem?: string,
    ][] = [
      // The job copied every row that the view had already passed on.
      [
        { [first]: [events, totals, daily].join("\n") },
        {
          [second]: rebuilt,
          ...copy,
          ...wait("copy"),
          [third + "migration.sql"]: recreate,
        },
        [],
      ],
      // Nothing says where the rows of the new table come from.
      [
        { [first]: [events, totals, daily].join("\n") },
        { [second]: rebuilt, [third + "migration.sql"]: recreate },
        // The new table is empty, so the view misses nothing.
        [],
      ],
      [
        { [first]: [events, rebuilt, totals, daily].join("\n") },
        { [third + "migration.sql"]: recreate },
        missing,
      ],
      // The view follows the name, so it never passed on the rows either.
      [
        { [first]: [events, rebuilt, totals, daily].join("\n") },
        { [third + "migration.sql"]: swap + "DROP VIEW daily;\n" + daily },
        missing,
      ],
      [
        { [first]: [events, totals, daily].join("\n") },
        {
          [second]: rebuilt,
          ...copy,
          ...wait("copy"),
          [third + "migration.sql"]: swap + "DROP VIEW daily;\n" + daily,
        },
        [],
      ],
      // It has passed on the rows that are now under the other name.
      [
        { [first]: [events, rebuilt, totals, daily].join("\n") },
        {
          [third + "migration.sql"]:
            swap +
            "RENAME TABLE rebuilt TO old;\nDROP VIEW daily;\n" +
            daily.replace("FROM events", "FROM old"),
        },
        [],
      ],
      // A second swap puts the first table back.
      [
        { [first]: [events, rebuilt, totals, daily].join("\n") },
        {
          [third + "migration.sql"]: swap + swap + "DROP VIEW daily;\n" + daily,
        },
        [],
      ],
      // The new view of that name starts over.
      [
        { [first]: [events, rebuilt, totals, daily].join("\n") },
        {
          [third + "migration.sql"]:
            swap +
            "DROP VIEW daily;\n" +
            daily +
            "\n" +
            "DROP VIEW daily;\n" +
            daily,
        },
        missing,
      ],
      // The job no longer accounts for every row of the new table.
      [
        { [first]: [events, totals, daily].join("\n") },
        {
          [second]: rebuilt,
          ...copy,
          ...wait("copy"),
          [third + "migration.sql"]:
            "INSERT INTO rebuilt VALUES (11, '2026-01-01', 1, '');\n" +
            recreate,
        },
        missing,
      ],
      // A new destination has the older rows only if a job copied them.
      [
        { [first]: [events, totals, daily].join("\n") },
        {
          [second]: other,
          "backfills/copy/backfill.json": copy["backfills/copy/backfill.json"]
            .replace("events", "totals")
            .replace("rebuilt", "other")
            .replace('"id"', '"n"'),
          "backfills/copy/backfill.sql":
            "INSERT INTO other (day, n) SELECT day, n FROM totals WHERE n >= {from:UInt64} AND n < {to:UInt64}",
          "backfills/copy/verify.sql":
            "SELECT count() >= 0 AND {from:UInt64} < {to:UInt64} AS ok FROM other",
          ...wait("copy"),
          [third + "migration.sql"]:
            "DROP VIEW daily;\nEXCHANGE TABLES totals AND other;\n" + daily,
        },
        [],
      ],
      [
        { [first]: [events, totals, daily].join("\n") },
        {
          [second]: other,
          ...intoOther,
          ...wait("history"),
          [third + "migration.sql"]:
            "DROP VIEW daily;\nEXCHANGE TABLES totals AND other;\n" + daily,
        },
        [],
      ],
      [
        { [first]: [events, totals, daily].join("\n") },
        {
          [second]: other,
          [third + "migration.sql"]:
            "DROP VIEW daily;\nEXCHANGE TABLES totals AND other;\n" + daily,
        },
        missing,
      ],
      // The job read the table that had the name before.
      [
        { [first]: [events, rebuilt, totals].join("\n") },
        {
          ...job("history", "events", "20260101000000_initial"),
          ...wait("history"),
          [third + "migration.sql"]: swap + daily,
        },
        missing,
      ],
      // Only the table that now has the other name holds rows.
      [
        { [first]: [events, totals].join("\n") },
        {
          [second]: rebuilt,
          [third + "migration.sql"]:
            swap + daily.replace("FROM events", "FROM rebuilt"),
        },
        missing,
      ],
      // A job needs an empty destination, whatever its name was.
      [
        { [first]: [events, totals, other].join("\n") },
        {
          [second]:
            "INSERT INTO other VALUES ('2026-01-01', 1);\nEXCHANGE TABLES totals AND other;",
          ...job("history", "events", "20260102000000_second"),
          ...wait("history"),
          [third + "migration.sql"]: daily,
        },
        missing,
        "writes to totals before this job can run",
      ],
      [
        { [first]: [events, totals, other].join("\n") },
        {
          [second]:
            "INSERT INTO totals VALUES ('2026-01-01', 1);\nEXCHANGE TABLES totals AND other;",
          ...job("history", "events", "20260102000000_second"),
          ...wait("history"),
          [third + "migration.sql"]: daily,
        },
        [],
      ],
      // A run from before the swap does not count after it.
      [
        {
          [first]: [events, rebuilt, totals].join("\n"),
          ...job("history", "events", "20260101000000_initial"),
        },
        {
          [second]: "ALTER TABLE rebuilt DROP COLUMN day;\n" + swap,
          ...wait("history"),
          [third + "migration.sql"]: "ALTER TABLE totals ADD COLUMN x UInt8;",
        },
        [],
        "backfill.sql",
      ],
      // A later migration cannot wait for a job whose table was swapped.
      [
        { [first]: [events, totals].join("\n") },
        {
          [second]: rebuilt,
          ...copy,
          ...wait("copy"),
          [third + "migration.sql"]: swap,
          "migrations/20260104000000_late/requires.json": '{"backfill":"copy"}',
          "migrations/20260104000000_late/migration.sql":
            "ALTER TABLE totals ADD COLUMN x UInt8;",
        },
        [],
        "removes or replaces a table of that job first",
      ],
    ];
    const results = yield* Effect.forEach(
      cases,
      ([base, branch, , problem]) =>
        Effect.gen(function* () {
          const { commit, report } = yield* repository(base);
          yield* commit(branch);
          return yield* report(problem ? 1 : 0);
        }),
      { concurrency: 3 },
    );
    for (const [i, { problems, reviews, unchecked }] of results.entries()) {
      const [, , backfills, problem] = cases[i]!;
      const seen = JSON.stringify({ problems, reviews, unchecked }, null, 1);
      expect(
        kinds(reviews.filter((r) => r.kind === "backfill")),
        i + seen,
      ).toEqual(backfills);
      expect(problems.length > 0, i + seen).toBe(!!problem);
      if (problem)
        expect(JSON.stringify(problems), i + seen).toContain(problem);
      expect(
        unchecked.filter((u) => u.failed),
        i + seen,
      ).toEqual([]);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("checks the history when the base commit has unreadable SQL", () =>
  Effect.gen(function* () {
    const { commit, report, fs, project } = yield* repository({
      [first]: events,
      "migrations/20260102000000_bad/migration.sql": "ALTER TABLE (",
    });
    yield* fs.remove(join(project, "migrations/20260102000000_bad"), {
      recursive: true,
    });
    yield* commit({
      [first]: events.replace("size UInt32", "size UInt64"),
      "migrations/20260103000000_drop/migration.sql": "DROP TABLE events;",
    });
    const result = yield* report(1, "--fail-on", "data-loss");
    // Nothing can have run the unreadable migration, so removing it is fine.
    expect(kinds(result.problems)).toEqual([
      ["history", "20260101000000_initial"],
    ]);
    expect(kinds(result.reviews)).toEqual([["data-loss", "events"]]);
    expect(result.unchecked).toMatchObject([{ failed: false }]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("accepts a repair of unreadable SQL and runs no Git hooks", () =>
  Effect.gen(function* () {
    const bad = "migrations/20260102000000_bad/migration.sql";
    const { commit, report, git, write, fs, project } = yield* repository({
      [first]: events,
      [bad]: "ALTER TABLE (",
    });
    yield* commit({ [bad]: "ALTER TABLE events ADD COLUMN early String;" });
    yield* write({
      ".git/test-hooks/post-index-change": "#!/bin/sh\ntouch hook-ran\n",
    });
    yield* fs.chmod(join(project, ".git/test-hooks/post-index-change"), 0o755);
    yield* git("config", "core.hooksPath", ".git/test-hooks");
    expect((yield* report(0)).problems).toEqual([]);
    expect(yield* fs.exists(join(project, "hook-ran"))).toBe(false);

    // Main repaired it in another way.
    yield* git("checkout", "-q", "main");
    yield* commit({ [bad]: "ALTER TABLE events ADD COLUMN other String;" });
    yield* git("checkout", "-q", "feature");
    expect(kinds((yield* report(1)).problems)).toEqual([
      ["history", "20260102000000_bad"],
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("does not confuse two projects of one repository", () =>
  Effect.gen(function* () {
    const { commit, git, report, fs, project } = yield* repository(
      { ["../a/" + first]: events },
      "b",
    );
    yield* fs.remove(join(project, "migrations"), { recursive: true });
    yield* commit({ "README.md": "Project b comes later" });
    yield* git("branch", "-f", "main");
    // Without an ID, only its place tells it apart.
    const legacy = "migrations/20260101000000_initial/001_totals.sql";
    yield* commit({ [legacy]: totals });
    expect(yield* report(0)).toMatchObject({
      problems: [],
      schema: [{ name: "totals", status: "added" }],
    });
    // The current format cannot be deployed without one.
    yield* git("mv", "b/" + legacy, "b/" + first);
    yield* commit({});
    expect((yield* report(1)).problems).toMatchObject([
      { kind: "migration", subject: ".clickbox.json" },
    ]);

    // Copying the ID of a project that is still there does not hide a change.
    const twins = yield* repository(
      {
        [first]: events,
        "../a/migrations/.clickbox.json": projectId.replaceAll("1", "2"),
        ["../a/" + first]: events,
      },
      "b",
    );
    yield* twins.commit({
      "migrations/.clickbox.json": projectId.replaceAll("1", "2"),
    });
    expect(kinds((yield* twins.report(1)).problems)).toEqual([
      ["history", ".clickbox.json"],
    ]);
    // Nor when the other project has only its ID so far.
    const fresh = projectId.replaceAll("1", "3");
    yield* twins.git("checkout", "-q", "main");
    yield* twins.commit({ "../c/migrations/.clickbox.json": fresh });
    yield* twins.git("checkout", "-q", "-b", "next");
    yield* twins.commit({ "migrations/.clickbox.json": fresh });
    expect(kinds((yield* twins.report(1)).problems)).toEqual([
      ["history", ".clickbox.json"],
    ]);
    yield* twins.git("rm", "-q", "c/migrations/.clickbox.json");
    yield* twins.commit({});
    expect(kinds((yield* twins.report(1)).problems)).toEqual([
      ["history", ".clickbox.json"],
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("compares queries outside the project and queries that moved", () =>
  Effect.gen(function* () {
    const { commit, report, git, fs, root } = yield* repository(
      {
        [first]: events,
        "tsconfig.json": mapper(
          {},
          { include: ["queries/**/*.sql", "../shared/**/*.sql"] },
        ),
        "../shared/read.sql": "SELECT id AS value FROM events",
        "queries/params.sql":
          "SELECT id FROM events WHERE size > {min:UInt32} AND id = {key:UInt32}",
        "queries/a.sql": "SELECT missing FROM events",
      },
      "app",
    );
    yield* commit({
      "../shared/read.sql": "SELECT note AS value FROM events",
      // The same parameters in another order.
      "queries/params.sql":
        "SELECT id FROM events WHERE id = {key:UInt32} AND size > {min:UInt32}",
    });
    yield* git("mv", "app/queries/a.sql", "app/queries/b.sql");
    const result = yield* report(1);
    expect(result.problems).toMatchObject([
      { subject: "queries/b.sql", existing: true },
    ]);
    expect(kinds(result.reviews)).toEqual([["contract", "../shared/read.sql"]]);
    expect(result.queries).toEqual({
      checked: 3,
      added: 0,
      removed: 0,
      changed: 1,
    });
    // Without any migrations left, the history is still worth reporting.
    yield* fs.remove(join(root, "app/migrations"), { recursive: true });
    const removed = yield* report(1);
    expect(kinds(removed.problems)).toContainEqual([
      "history",
      "20260101000000_initial",
    ]);
    expect(removed.schema).toEqual([{ name: "events", status: "removed" }]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("does not run a finished backfill again for a new view", () =>
  Effect.gen(function* () {
    const gate = '{"backfill":"history"}';
    const { commit, report } = yield* repository({
      [first]: events + "\n" + totals,
      ...job("history", "events", "20260101000000_initial"),
      "migrations/20260102000000_second/requires.json": gate,
      [second]: "ALTER TABLE events ADD COLUMN more UInt32;",
    });
    yield* commit({
      "migrations/20260103000000_view/requires.json": gate,
      "migrations/20260103000000_view/migration.sql":
        "CREATE MATERIALIZED VIEW daily TO totals AS SELECT day, count() AS n FROM events GROUP BY day;",
    });
    const result = yield* report(1, "--fail-on", "backfill");
    expect(result.problems).toEqual([]);
    expect(kinds(result.reviews)).toEqual([["backfill", "daily"]]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("knows that main waited for a job after the branch started", () =>
  Effect.gen(function* () {
    const { commit, report, git } = yield* repository({
      [first]: events + "\n" + totals,
      ...job("history", "events", "20260101000000_initial"),
    });
    yield* commit({
      "migrations/20260103000000_view/migration.sql":
        "CREATE MATERIALIZED VIEW daily TO totals AS SELECT day, count() AS n FROM events GROUP BY day;",
    });
    yield* report(0, "--fail-on", "backfill");
    yield* git("checkout", "-q", "main");
    yield* commit({
      "migrations/20260102000000_second/requires.json":
        '{"backfill":"history"}',
      [second]: "ALTER TABLE events ADD COLUMN more UInt32;",
    });
    yield* git("checkout", "-q", "feature");
    const result = yield* report(1, "--fail-on", "backfill");
    expect(result.problems).toEqual([]);
    expect(kinds(result.reviews)).toEqual([["backfill", "daily"]]);

    // Taking over the job that main ran does not change it.
    const file = "backfills/history/backfill.json";
    const wider = {
      [file]: job("history", "events", "20260101000000_initial")[file]!.replace(
        '"to":10',
        '"to":20',
      ),
    };
    yield* git("checkout", "-q", "main");
    yield* commit(wider);
    yield* git("checkout", "-q", "feature");
    yield* commit({
      ...wider,
      "migrations/20260103000000_view/requires.json": '{"backfill":"history"}',
    });
    expect((yield* report(0)).problems).toEqual([]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("reviews a branch together with rows and jobs that main has now", () =>
  Effect.gen(function* () {
    // Main ran the job, and then this branch replaces its table.
    const gate = '{"backfill":"history"}';
    const stale = yield* repository({
      [first]: events + "\n" + totals,
      ...job("history", "events", "20260101000000_initial"),
    });
    yield* stale.commit({
      "migrations/20260103000000_replace/migration.sql":
        "DROP TABLE totals;\n" + totals,
      "migrations/20260104000000_wait/requires.json": gate,
      "migrations/20260104000000_wait/migration.sql":
        "ALTER TABLE events ADD COLUMN b String;",
    });
    yield* stale.report(0);
    yield* stale.git("checkout", "-q", "main");
    yield* stale.commit({
      "migrations/20260102000000_second/requires.json": gate,
      [second]: "ALTER TABLE events ADD COLUMN a String;",
    });
    yield* stale.git("checkout", "-q", "feature");
    expect((yield* stale.report(1)).problems).toMatchObject([
      {
        subject: "20260104000000_wait",
        details: [expect.stringContaining("removes or replaces a table")],
      },
    ]);

    // A job that only main has, on a column that only main has.
    const behind = yield* repository({ [first]: events + "\n" + totals });
    yield* behind.commit({
      "migrations/20260103000000_view/requires.json": gate,
      "migrations/20260103000000_view/migration.sql":
        "CREATE MATERIALIZED VIEW daily TO totals AS SELECT day, count() AS n FROM events GROUP BY day;",
    });
    yield* behind.git("checkout", "-q", "main");
    yield* behind.commit({
      [second]: "ALTER TABLE events ADD COLUMN seq UInt64;",
      ...job("history", "events", "20260102000000_second", "seq"),
    });
    yield* behind.git("checkout", "-q", "feature");
    const ready = yield* behind.report(0, "--fail-on", "backfill");
    expect(kinds(ready.reviews)).toEqual([["deploy", "daily"]]);
    // Main removes the column, and the branch still has it.
    yield* behind.git("merge", "-q", "main", "-m", "Update");
    yield* behind.git("checkout", "-q", "main");
    yield* behind.commit({
      "migrations/20260102000001_drop/migration.sql":
        "ALTER TABLE events DROP COLUMN seq;",
    });
    yield* behind.git("checkout", "-q", "feature");
    expect((yield* behind.report(1)).problems).toMatchObject([
      { subject: "20260103000000_view" },
    ]);

    // Main widened the job and ran it. The branch only formatted the old one.
    const range = "backfills/history/backfill.json";
    const old = job("history", "events", "20260101000000_initial");
    const wide = yield* repository({ [first]: events + "\n" + totals, ...old });
    yield* wide.commit({
      [range]: old[range]! + "\n",
      "migrations/20260103000000_wait/requires.json": gate,
      "migrations/20260103000000_wait/migration.sql":
        "ALTER TABLE events ADD COLUMN b String;",
    });
    yield* wide.git("checkout", "-q", "main");
    yield* wide.commit({
      [range]: old[range]!.replace('"to":10', '"to":20'),
      "migrations/20260102000000_second/requires.json": gate,
      [second]: "ALTER TABLE events ADD COLUMN a String;",
    });
    yield* wide.git("checkout", "-q", "feature");
    expect((yield* wide.report(1)).problems).toMatchObject([
      { details: [expect.stringContaining("changed after it finished")] },
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("reviews a branch together with tables and IDs that main has now", () =>
  Effect.gen(function* () {
    // Main dropped a table that the branch changes.
    const dropped = yield* repository({ [first]: events + "\n" + totals });
    yield* dropped.commit({
      "migrations/20260103000000_add/migration.sql":
        "ALTER TABLE events ADD COLUMN b String;",
    });
    yield* dropped.git("checkout", "-q", "main");
    yield* dropped.commit({ [second]: "DROP TABLE events;" });
    yield* dropped.git("checkout", "-q", "feature");
    expect(yield* dropped.report(0)).toMatchObject({
      problems: [],
      unchecked: [{ part: "Changes on the base branch" }],
    });

    // Both sides start the project, with different tables.
    const start = Effect.fn(function* (
      main: Record<string, string>,
      branch: Record<string, string>,
    ) {
      const repo = yield* repository({ "README.md": "No tables yet" });
      yield* repo.git("checkout", "-q", "main");
      yield* repo.git("rm", "-q", "migrations/.clickbox.json");
      yield* repo.commit({});
      yield* repo.git("checkout", "-q", "-b", "start");
      yield* repo.commit(branch);
      yield* repo.git("checkout", "-q", "main");
      yield* repo.commit(main);
      yield* repo.git("checkout", "-q", "start");
      return repo;
    });
    const id = { "migrations/.clickbox.json": projectId };
    const legacy = yield* start(
      { "migrations/20260101000000_initial/001_events.sql": events },
      { ...id, [second]: totals },
    );
    expect((yield* legacy.report(1)).problems).toMatchObject([
      { message: expect.stringContaining("adds a project ID") },
    ]);
    const replicated = (sql: string) =>
      sql.replace("MergeTree", "ReplicatedMergeTree('/tables/t', 'one')");
    const cluster = yield* start(
      { ...id, [first]: replicated(events) },
      { ...id, [second]: replicated(totals) },
    );
    expect(yield* cluster.report(0)).toMatchObject({
      problems: [],
      unchecked: [{ part: "Deployment", failed: false }],
    });
    // Main can deploy its view and the change to it, but not this new table.
    const view =
      "CREATE MATERIALIZED VIEW daily TO totals AS SELECT day, count() AS n FROM events GROUP BY day;";
    const shared = yield* repository({ [first]: events + "\n" + totals });
    yield* shared.commit({
      [second]: view,
      "migrations/20260104000000_copies/migration.sql": replicated(
        events.replace("events", "copies"),
      ),
    });
    yield* shared.git("checkout", "-q", "main");
    yield* shared.commit({ "README.md": "Other work" });
    yield* shared.commit({
      [second]: view,
      "migrations/20260103000000_query/migration.sql":
        "ALTER TABLE daily MODIFY QUERY SELECT day, count() AS n FROM events WHERE size > 1 GROUP BY day;",
    });
    yield* shared.git("checkout", "-q", "feature");
    expect((yield* shared.report(1)).problems).toMatchObject([
      { message: "cannot be deployed by Clickbox." },
    ]);
    const clash = yield* start(
      { ...id, [first]: events },
      { ...id, [second]: events },
    );
    expect((yield* clash.report(0)).unchecked).toMatchObject([
      { part: "Changes on the base branch" },
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("does not reuse a backfill that ran before its source was filled", () =>
  Effect.gen(function* () {
    const view =
      "CREATE MATERIALIZED VIEW daily TO totals AS SELECT day, count() AS n FROM events GROUP BY day;";
    const feed = Object.fromEntries(
      Object.entries(job("feed", "raw", "20260102000000_second")).map(
        ([path, text]) => [
          path,
          text
            .replaceAll("totals", "events")
            .replace("(day, n) SELECT day, count()", "(id, day) SELECT id, day")
            .replace(" GROUP BY day", ""),
        ],
      ),
    );
    const files = {
      [first]: [events, totals, events.replace("events", "raw")].join("\n"),
      ...job("history", "events", "20260101000000_initial"),
      ...feed,
      "migrations/20260102000000_second/requires.json":
        '{"backfill":"history"}',
      [second]: "ALTER TABLE raw ADD COLUMN a String;",
    };
    const gate = "migrations/20260103000000_third/";
    const waiting = { [gate + "requires.json"]: '{"backfill":"feed"}' };
    // Both jobs are done on main.
    const old = yield* repository({
      ...files,
      ...waiting,
      [gate + "migration.sql"]: "ALTER TABLE raw ADD COLUMN b String;",
    });
    yield* old.commit({ "migrations/20260104000000_view/migration.sql": view });
    const done = yield* old.report(1, "--fail-on", "backfill");
    expect(done.problems).toEqual([]);
    expect(kinds(done.reviews)).toContainEqual(["backfill", "daily"]);
    // A finished job cannot run again for more rows.
    const range = "backfills/feed/backfill.json";
    yield* old.commit({
      [range]: feed[range]!.replace('"to":10', '"to":20'),
      "migrations/20260104000000_view/requires.json": '{"backfill":"feed"}',
    });
    expect((yield* old.report(1)).problems).toMatchObject([
      { details: [expect.stringContaining("changed after it finished")] },
    ]);
    // The view is only replaced after that job, so it misses those rows.
    const paused = yield* repository({
      [first]: [events, totals, events.replace("events", "raw"), view].join(
        "\n",
      ),
    });
    yield* paused.commit({
      ...feed,
      [second]: "DROP VIEW daily;",
      [gate + "migration.sql"]: view,
      ...waiting,
    });
    const missed = yield* paused.report(1, "--fail-on", "backfill");
    expect(missed.problems).toEqual([]);
    expect(kinds(missed.reviews)).toContainEqual(["backfill", "daily"]);
    // A job cannot have run before a new migration that it requires.
    const history = "backfills/history/backfill.json";
    const seeded = yield* repository({
      [first]: events + "\n" + totals,
      ...job("history", "events", "20260101000000_initial"),
    });
    yield* seeded.commit({
      [second]: "INSERT INTO events (id) VALUES (1);",
      [history]: job("history", "events", "20260102000000_second")[history]!,
      [gate + "migration.sql"]: view,
    });
    const after = yield* seeded.report(0, "--fail-on", "backfill");
    expect(kinds(after.reviews)).toContainEqual(["deploy", "daily"]);
    // The view itself waits for the second job.
    const next = yield* repository(files);
    yield* next.commit({ ...waiting, [gate + "migration.sql"]: view });
    const late = yield* next.report(1, "--fail-on", "backfill");
    expect(late.problems).toEqual([]);
    expect(kinds(late.reviews)).toEqual([["backfill", "daily"]]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("checks the SQL of a backfill on the schema it runs on", () =>
  Effect.gen(function* () {
    const initial = "20260101000000_initial";
    const name = "backfills/history/";
    const files = job("history", "events", initial);
    const third = "migrations/20260103000000_third/";
    const view =
      "CREATE MATERIALIZED VIEW daily TO totals AS SELECT day, count() AS n FROM events GROUP BY day;";
    const { commit, report } = yield* repository({
      [first]: events + "\n" + totals,
    });
    const insert = files[name + "backfill.sql"]!;
    for (const [change, reason] of [
      [{ "backfill.sql": insert.replace("n)", "gone)") }, "totals.gone"],
      [
        { "backfill.sql": insert.replace("day, count()", "day") },
        "selects 1 columns and writes 2",
      ],
      [
        {
          "backfill.sql": insert
            .replace("INSERT", "-- Copy\nINSERT")
            .replace("n)", "gone)"),
        },
        "totals.gone",
      ],
      [
        {
          "backfill.sql": insert
            .replace(" (day, n)", "")
            .replace("day, count()", "day"),
        },
        "selects 1 columns and writes 2",
      ],
      [{ "backfill.sql": insert.replace("n)", "day)") }, "totals.day twice"],
      [{ "backfill.sql": insert.replace("n)", '"n""x", gone)') }, 'totals.n"x'],
      [
        {
          "verify.sql": "SELECT toString({from:UInt64} < {to:UInt64}) AS ok",
        },
        "returns ok as String",
      ],
      [
        { "backfill.sql": insert.replace("count()", "max(gone)") },
        "backfill.sql is not valid: UNKNOWN_IDENTIFIER",
      ],
      [
        { "backfill.sql": insert.replace("count()", "quantile(2)(size)") },
        "backfill.sql is not valid: PARAMETER_OUT_OF_BOUND",
      ],
      [
        { "verify.sql": "SELECT {from:UInt64} < {to:UInt64} AS passed" },
        "verify.sql does not return a column named ok",
      ],
    ] as const) {
      yield* commit({
        ...files,
        // The schema is replayed up to here.
        [second]: "ALTER TABLE events ADD COLUMN x UInt32; -- Roll out first",
        ...Object.fromEntries(
          Object.entries(change).map(([file, sql]) => [name + file, sql]),
        ),
        [third + "requires.json"]: '{"backfill":"history"}',
        [third + "migration.sql"]: view,
      });
      const result = yield* report(1);
      expect(result.problems).toMatchObject([
        { details: [expect.stringContaining(reason)] },
      ]);
      expect(kinds(result.reviews)).toContainEqual(["backfill", "daily"]);
    }
    yield* commit({
      ...files,
      [name + "backfill.sql"]:
        "/* Älter */ " + insert.replace(" (day, n)", "") + "; -- Done",
      [name + "verify.sql"]: files[name + "verify.sql"] + "; -- Done",
    });
    expect(yield* report(0, "--fail-on", "backfill")).toMatchObject({
      problems: [],
      unchecked: [],
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("checks a backfill at every statement that waits for it", () =>
  Effect.gen(function* () {
    const initial = "20260101000000_initial";
    const third = "migrations/20260103000000_third/";
    // Deploying checks the job before each statement that waits for it.
    const both = yield* repository({
      [first]: events + "\n" + totals,
      ...job("history", "events", initial, "size"),
    });
    yield* both.commit({
      [third + "requires.json"]: '{"backfill":"history"}',
      [third + "migration.sql"]:
        "ALTER TABLE events DROP COLUMN size;\nALTER TABLE events ADD COLUMN b String;",
    });
    expect((yield* both.report(1)).problems).toMatchObject([
      { details: [expect.stringContaining("matching range column")] },
    ]);
    // A job that has run is refused when its range column has another type.
    yield* both.commit({
      [third + "migration.sql"]:
        "ALTER TABLE events MODIFY COLUMN size UInt64;\nALTER TABLE events ADD COLUMN b String;",
    });
    expect((yield* both.report(1)).problems).toMatchObject([
      { details: [expect.stringContaining("changes after it runs")] },
    ]);
    // It is verified again after a change to its tables, which must still work.
    yield* both.commit({
      "backfills/history/verify.sql":
        "SELECT count(note) >= 0 AS ok FROM events WHERE size >= {from:UInt64} AND size < {to:UInt64}",
      [third + "migration.sql"]:
        "ALTER TABLE events DROP COLUMN note;\nALTER TABLE events ADD COLUMN b String;",
    });
    expect((yield* both.report(1)).problems).toMatchObject([
      {
        details: [
          expect.stringContaining(
            "verify.sql is not valid: UNKNOWN_IDENTIFIER",
          ),
        ],
      },
    ]);
    // Other changes to its tables are fine.
    yield* both.commit({
      [third + "migration.sql"]:
        "ALTER TABLE events ADD COLUMN a String;\nALTER TABLE events ADD COLUMN b String;",
    });
    expect(yield* both.report(0)).toMatchObject({
      problems: [],
      unchecked: [],
    });

    // Main ran the job, and then dropped its range column.
    const gate = '{"backfill":"history"}';
    const old = yield* repository({
      [first]: events + "\n" + totals,
      ...job("history", "events", initial, "size"),
      "migrations/20260102000000_second/requires.json": gate,
      [second]: "ALTER TABLE events DROP COLUMN size;",
    });
    yield* old.commit({
      [third + "requires.json"]: gate,
      [third + "migration.sql"]: "ALTER TABLE events ADD COLUMN b String;",
    });
    expect((yield* old.report(1)).problems).toMatchObject([
      {
        subject: "20260103000000_third",
        details: [expect.stringContaining("matching range column")],
      },
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.each(["version 2", "unversioned"] as const)(
  "neither sends requests nor reads files for the SQL of a backfill: %s",
  (version) =>
    Effect.gen(function* () {
      const server = yield* requestCounter;
      // The counter works.
      yield* Effect.promise(() => fetch(server.url));
      expect(server.requests()).toBe(1);
      // Without a structure, ClickHouse reads the file to find its columns.
      const remote = `url('${server.url}/rows.tsv', 'TSV')`;
      const name = "backfills/history/";
      const files = job("history", "events", "20260101000000_initial");
      const spec = JSON.parse(files[name + "backfill.json"]!);
      const { source, destination, requires } = spec;
      const versions = {
        "version 2": files[name + "backfill.json"]!,
        unversioned: JSON.stringify({
          source,
          destination,
          requires,
          from: 0,
          to: 10,
          batchSize: 5,
        }),
      };
      const bounds = "{from:UInt64} < {to:UInt64}";
      const { commit, report, root, write } = yield* repository({
        [first]: events + "\n" + totals,
      });
      // The report must not depend on what a file contains.
      const type = `if(file('${join(root, "local.txt")}') = 'yes', 'UInt8', 'NoSuchType')`;
      // The embedded engine does read it for a DESCRIBE.
      const describe = Effect.gen(function* () {
        const db = yield* Database;
        return yield* db.rows(`DESCRIBE TABLE (SELECT CAST(1, ${type}))`);
      }).pipe(Effect.provide(Database.chdb));
      yield* write({ "local.txt": "yes" });
      expect(yield* describe).toMatchObject([{ type: "UInt8" }]);
      yield* write({ "local.txt": "no" });
      expect(yield* Effect.flip(describe)).toMatchObject({
        reason: "UNKNOWN_TYPE",
      });
      const cases = [
        [
          "verify.sql",
          `SELECT count() > 0 AS ok FROM ${remote} WHERE ${bounds}`,
        ],
        [
          "verify.sql",
          `SELECT (SELECT count() FROM ${remote}) > 0 AND ${bounds} AS ok`,
        ],
        ["verify.sql", `SELECT ${bounds} AS ok, CAST(1, ${type}) AS other`],
        // This depends on the bounds, which are made up here.
        [
          "verify.sql",
          "SELECT quantile(2 / ({to:UInt64} - {from:UInt64}))(size) >= 0 AS ok FROM events",
        ],
        // Functions can also be passed by name.
        [
          "verify.sql",
          `SELECT ${bounds} AS ok, CAST(1, if(arrayMap(file, ['${join(root, "local.txt")}'])[1] = 'yes', 'UInt8', 'NoSuchType')) AS other`,
        ],
        [
          "verify.sql",
          `SELECT ${bounds} AS ok, * APPLY(file) FROM (SELECT '${join(root, "local.txt")}' AS path)`,
        ],
        [
          "verify.sql",
          `SELECT ${bounds} AND dictGet('missing', 'n', toUInt64(1)) > 0 AS ok`,
        ],
        [
          "verify.sql",
          `SELECT ${bounds} AND arrayMap(dictGet, ['missing'], ['n'], [1])[1] > 0 AS ok`,
        ],
        [
          "backfill.sql",
          files[name + "backfill.sql"]!.replace(
            "count()",
            `count() + (SELECT count() FROM ${remote})`,
          ),
        ],
        [
          "backfill.sql",
          files[name + "backfill.sql"]!.replace(
            "count()",
            `count() + CAST(1, ${type})`,
          ),
        ],
      ] as const;
      const seen: unknown[] = [];
      for (const [file, sql] of cases) {
        yield* commit({
          ...files,
          [name + "backfill.json"]: versions[version],
          [name + file]: sql,
          "migrations/20260103000000_view/requires.json":
            '{"backfill":"history"}',
          "migrations/20260103000000_view/migration.sql":
            "CREATE MATERIALIZED VIEW daily TO totals AS SELECT day, count() AS n FROM events GROUP BY day;",
        });
        const result = yield* report(0);
        seen.push([file, server.requests(), result.problems, result.unchecked]);
      }
      expect(seen).toEqual(
        cases.map(([file]) => [
          file,
          1,
          [],
          [
            {
              part: "Backfill job history",
              reason: "The embedded engine cannot check " + file,
              failed: false,
            },
          ],
        ]),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const numbers = ["--from", "0", "--to", "10", "--batch-size", "5"];
const dates = ["--from", "2026-01-01", "--to", "2026-02-01"];
const times = [
  "--from",
  "2026-01-01T00:00:00Z",
  "--to",
  "2026-01-02T00:00:00Z",
];
// The first is written without a version.
it.live.each([
  ["plain", "ids", ...numbers],
  ["ranged", "ids", ...numbers, "--strategy", "range"],
  ["dates", "days", ...dates, "--batch-size", "7"],
  ["times", "times", ...times, "--batch-size", "1", "--unit", "hour"],
] as const)(
  "fully checks the jobs that backfill create writes: %s",
  ([name, table, ...options]) =>
    Effect.gen(function* () {
      const { fs, commit, report, project } = yield* repository({
        [first]: `CREATE TABLE events (id UInt32, day Date, at DateTime('UTC')) ENGINE = MergeTree ORDER BY id;
CREATE TABLE ids (id UInt32, n UInt64) ENGINE = MergeTree ORDER BY id;
CREATE TABLE days (day Date, n UInt64) ENGINE = MergeTree ORDER BY day;
CREATE TABLE times (at DateTime('UTC'), n UInt64) ENGINE = MergeTree ORDER BY at;`,
      });
      const views = { ids: "id", days: "day", times: "at" };
      yield* commit({
        [second]: Object.entries(views)
          .map(
            ([table, key]) =>
              `CREATE MATERIALIZED VIEW ${table}_mv TO ${table} AS SELECT ${key}, count() AS n FROM events GROUP BY ${key};`,
          )
          .join("\n"),
      });
      const view = table + "_mv";
      const made = yield* capture(
        process.execPath,
        [cli, "backfill", "create", name, "--view", view, ...options],
        project,
      );
      expect(made.status, made.stdout + made.stderr).toBe(0);
      yield* commit({});
      const good = yield* report(0);
      expect(good.unchecked).toEqual([]);
      expect(kinds(good.reviews)).toContainEqual(["deploy", view]);
      // A syntax error is no reason to skip a check.
      const verify = `backfills/${name}/verify.sql`;
      const valid = yield* fs.readFileString(join(project, verify));
      yield* commit({ [verify]: valid.replace(/[\s;]*$/, " FROM") });
      const broken = yield* report(0);
      expect(broken.unchecked).toEqual([]);
      expect(kinds(broken.reviews)).toContainEqual(["backfill", view]);
      yield* commit({ [verify]: valid });
      // Each of its files is really checked.
      const directory = `backfills/${name}/`;
      for (const file of ["backfill.sql", "verify.sql"]) {
        const path = directory + file;
        const sql = yield* fs.readFileString(join(project, path));
        yield* commit({ [path]: sql.replace("count()", "max(gone)") });
        const bad = yield* report(0);
        expect(bad.unchecked).toEqual([]);
        expect(kinds(bad.reviews)).toContainEqual(["backfill", view]);
        yield* commit({ [path]: sql });
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("says when a parallel backfill has to run in sequence", () =>
  Effect.gen(function* () {
    const { project, commit, report } = yield* repository({
      [first]:
        events +
        "\nCREATE TABLE ids (id UInt32, n UInt64) ENGINE = MergeTree ORDER BY id;" +
        "\nCREATE TABLE sums (n UInt64) ENGINE = MergeTree ORDER BY n;",
    });
    const view =
      "CREATE MATERIALIZED VIEW ids_mv TO ids AS SELECT id, count() AS n FROM events GROUP BY id;";
    const reader =
      "CREATE MATERIALIZED VIEW sums_mv TO sums AS SELECT n FROM ids;";
    yield* commit({ [second]: view + "\n" + reader });
    const made = yield* capture(
      process.execPath,
      [cli, "backfill", "create", "copy", "--view", "ids_mv"].concat(
        ["--from", "0", "--to", "10", "--batch-size", "5"],
        ["--concurrency", "2"],
      ),
      project,
    );
    expect(made.status, made.stdout + made.stderr).toBe(0);
    yield* commit({});
    const note = {
      kind: "deploy",
      subject: "backfills/copy",
      message:
        "copies batches in parallel, but the view sums_mv reads ids. Run it with --concurrency 1.",
    };
    const parallel = yield* report(0);
    expect(parallel.problems).toEqual([]);
    expect(parallel.reviews).toContainEqual(note);
    // Without that view, it can.
    yield* commit({ [second]: view });
    const alone = yield* report(0);
    expect(alone.problems).toEqual([]);
    expect(alone.reviews).not.toContainEqual(note);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("also lists what it skipped of a job that cannot run", () =>
  Effect.gen(function* () {
    const { commit, report } = yield* repository({
      [first]: events + "\n" + totals,
    });
    const files = job("history", "events", "20260101000000_initial");
    const sql = "backfills/history/backfill.sql";
    yield* commit({
      ...files,
      [sql]: files[sql]!.replace("count()", "length(file('a.txt'))"),
      "backfills/history/verify.sql":
        "SELECT {from:UInt64} < {to:UInt64} AS passed",
      "migrations/20260102000000_second/requires.json":
        '{"backfill":"history"}',
      [second]: "ALTER TABLE events ADD COLUMN a String;",
    });
    const { problems, unchecked } = yield* report(1);
    expect(problems).toMatchObject([
      { details: ["verify.sql does not return a column named ok."] },
    ]);
    expect(unchecked).toMatchObject([
      { reason: "The embedded engine cannot check backfill.sql" },
    ]);
    // The order of the files makes no difference.
    yield* commit({
      [sql]: files[sql]!.replace("count()", "max(gone)"),
      "backfills/history/verify.sql":
        "SELECT {from:UInt64} < {to:UInt64} AND file('a.txt') = '' AS ok",
    });
    const other = yield* report(1);
    expect(other.problems).toMatchObject([
      { details: [expect.stringContaining("backfill.sql is not valid")] },
    ]);
    expect(other.unchecked).toMatchObject([
      { reason: "The embedded engine cannot check verify.sql" },
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live(
  "refuses changes to a finished job that a new database cannot run",
  () =>
    Effect.gen(function* () {
      const spec = "backfills/history/backfill.json";
      const requiring = (migration: string) => ({
        [spec]: job("history", "events", migration)[spec]!,
      });
      const files = {
        [first]: events + "\n" + totals,
        ...job("history", "events", "20260101000000_initial"),
        "migrations/20260102000000_second/requires.json":
          '{"backfill":"history"}',
        [second]: "ALTER TABLE events ADD COLUMN a String;",
      };
      const third = "20260103000000_third";
      const added = {
        [`migrations/${third}/migration.sql`]:
          "ALTER TABLE events ADD COLUMN b String;",
      };
      const { commit, report } = yield* repository(files);
      yield* commit(added);
      expect((yield* report(0)).problems).toEqual([]);
      for (const later of [third, "20260104000000_missing"]) {
        yield* commit(requiring(later));
        expect((yield* report(1)).problems).toMatchObject([
          {
            kind: "migration",
            subject: "20260102000000_second",
            details: ["history: Missing or cyclic prerequisite " + later],
          },
        ]);
      }
      // Every other check applies as well, on the schema of that time.
      const good = requiring("20260101000000_initial");
      for (const [change, detail] of [
        [{ [spec]: good[spec]!.replace(":5", ":0") }, "batchSize"],
        [
          {
            ...good,
            "backfills/history/verify.sql":
              "SELECT max(a) = '' AND {from:UInt64} < {to:UInt64} AS ok FROM events",
          },
          "verify.sql is not valid",
        ],
      ] as const) {
        yield* commit(change);
        expect((yield* report(1)).problems).toMatchObject([
          {
            subject: "20260102000000_second",
            details: [expect.stringContaining(detail)],
          },
        ]);
      }
      yield* commit({
        [spec]: good[spec]!.replace(":5", ":2"),
        "backfills/history/verify.sql":
          "SELECT {from:UInt64} < {to:UInt64} AS ok",
      });
      expect((yield* report(0)).problems).toEqual([]);
      // Nor can it require anything once it is gone.
      const removed = yield* repository(files);
      yield* removed.fs.remove(join(removed.project, "backfills"), {
        recursive: true,
      });
      yield* removed.commit({});
      expect((yield* removed.report(1)).problems).toMatchObject([
        {
          kind: "migration",
          subject: "20260102000000_second",
          message: expect.stringContaining("Restore backfills/history"),
        },
      ]);
      const { [spec]: _, ...without } = files as Record<string, string>;
      const missing = yield* repository(without);
      yield* missing.commit(added);
      expect((yield* missing.report(0)).problems).toEqual([]);
      // A mistake that is already on the base branch does not fail this one.
      const existing = yield* repository({ ...files, ...requiring(third) });
      yield* existing.commit(added);
      expect((yield* existing.report(0)).problems).toEqual([]);
      yield* existing.commit({
        [spec]: requiring(third)[spec]!.replace(":5", ":2"),
      });
      expect((yield* existing.report(0)).problems).toEqual([]);

      // Main corrected a draft job and waited for it. This branch changed the
      // same file, and keeps what the job required before.
      const draft = yield* repository({
        [first]: files[first],
        ...job("history", "events", third),
      });
      yield* draft.git("checkout", "-q", "main");
      yield* draft.commit({
        ...files,
        ...requiring("20260101000000_initial"),
      });
      yield* draft.git("checkout", "-q", "feature");
      yield* draft.commit({
        ...added,
        [spec]: requiring(third)[spec]!.replace(
          '"batchSize":5',
          '"batchSize":2',
        ),
      });
      expect((yield* draft.report(1)).problems).toMatchObject([
        {
          subject: "20260102000000_second",
          details: ["history: Missing or cyclic prerequisite " + third],
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// A migration that waits for a backfill, and rows for its destination.
const seeding = () => {
  const view =
    "CREATE MATERIALIZED VIEW daily TO totals AS SELECT day, count() AS n FROM events GROUP BY day;";
  const gate = "migrations/20260103000000_third/";
  const wait = (name: string) => ({
    [gate + "requires.json"]: JSON.stringify({ backfill: name }),
    [gate + "migration.sql"]: "ALTER TABLE events ADD COLUMN a String;",
  });
  const history = job("history", "events", "20260102000000_second");
  const spec = "backfills/history/backfill.json";
  const refused = (by: string) => [
    {
      details: [
        by +
          " writes to totals before this job can run. A backfill needs an empty destination.",
      ],
    },
  ];
  const row = "INSERT INTO totals (day, n) VALUES ('2026-01-01', 1);";
  const plain = JSON.stringify({
    source: "events",
    destination: "totals",
    requires: "20260102000000_second",
    from: 0,
    to: 10,
    batchSize: 5,
  });
  const { requires: _, ...free } = JSON.parse(plain);
  const draft: Record<string, string> = {
    ...history,
    [spec]: JSON.stringify(free),
  };
  return { view, gate, wait, history, spec, refused, row, plain, free, draft };
};

it.live("checks a changed job at every migration that waited for it", () =>
  Effect.gen(function* () {
    const gate = '{"backfill":"history"}';
    const { commit, report } = yield* repository({
      [first]: events + "\n" + totals,
      ...job("history", "events", "20260101000000_initial"),
      "migrations/20260102000000_second/requires.json": gate,
      [second]: "ALTER TABLE events DROP COLUMN note;",
      "migrations/20260103000000_third/requires.json": gate,
      "migrations/20260103000000_third/migration.sql":
        "ALTER TABLE events ADD COLUMN b String;",
    });
    const verify = (column: string) => ({
      "backfills/history/verify.sql": `SELECT max(${column}) >= 0 AND {from:UInt64} < {to:UInt64} AS ok FROM events`,
    });
    yield* commit(verify("size"));
    expect((yield* report(0)).problems).toEqual([]);
    // Only the first one still has this column.
    yield* commit(verify("length(note)"));
    expect((yield* report(1)).problems).toMatchObject([
      {
        subject: "20260103000000_third",
        details: [expect.stringContaining("verify.sql is not valid")],
      },
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("does not let a migration take over existing tables", () =>
  Effect.gen(function* () {
    const adopt = "migrations/20260102000000_adopt/migration.sql";
    const create = events.replace("TABLE", "TABLE IF NOT EXISTS");
    const { commit, report } = yield* repository({ [first]: events });
    // Deploying looks at the names before it runs the first statement.
    const attempts: Record<string, string>[] = [
      { [adopt]: create },
      {
        [adopt]: create,
        "migrations/20260101500000_move/migration.sql":
          "RENAME TABLE events TO archive;",
      },
    ];
    for (const files of attempts) {
      yield* commit(files);
      expect((yield* report(1)).problems).toContainEqual(
        expect.objectContaining({
          subject: "20260102000000_adopt",
          message: expect.stringContaining("adopts events"),
        }),
      );
    }

    const external = "external/upstream.sql";
    const upstream = events.replace("events", "upstream");
    const note = expect.objectContaining({
      kind: "deploy",
      subject: "upstream",
      message: expect.stringContaining("Deploying is refused if it exists"),
    });
    for (const sql of [upstream, "RENAME TABLE events TO upstream;"]) {
      const owned = yield* repository({
        [first]: events,
        [external]: upstream,
      });
      yield* owned.fs.remove(join(owned.project, external));
      yield* owned.commit({ [second]: sql });
      const result = yield* owned.report(0);
      expect(result.problems).toEqual([]);
      expect(result.reviews).toContainEqual(note);
    }
    // The first adoption records tables that exist.
    const start = yield* repository({ [external]: upstream });
    yield* start.fs.remove(join(start.project, external));
    yield* start.commit({ [adopt]: upstream });
    const adopted = yield* start.report(0);
    expect(adopted.problems).toEqual([]);
    expect(adopted.reviews).toEqual([]);
    // Their rows do not reach a new view, but an adopted view has them.
    const daily =
      "CREATE MATERIALIZED VIEW daily TO totals AS SELECT day, count() AS n FROM upstream GROUP BY day;";
    const later = "migrations/20260103000000_daily/migration.sql";
    yield* start.commit({ [later]: totals + "\n" + daily });
    expect(kinds((yield* start.report(0)).reviews)).toEqual([
      ["backfill", "daily"],
    ]);
    yield* start.fs.remove(join(start.project, dirname(later)), {
      recursive: true,
    });
    yield* start.commit({ [adopt]: [upstream, totals, daily].join("\n") });
    expect((yield* start.report(0)).reviews).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("reports external tables that the first migrations take over", () =>
  Effect.gen(function* () {
    const external = "external/upstream.sql";
    const upstream = events.replace("events", "upstream");
    const adopt = "migrations/20260102000000_adopt/migration.sql";
    const attempts: Record<string, string>[] = [
      { [first]: upstream },
      { [first]: "DROP TABLE IF EXISTS upstream;" },
      // Only the first migration can record existing tables.
      { [first]: events, [adopt]: upstream },
    ];
    for (const files of attempts) {
      const { fs, project, git, commit, report } = yield* repository({
        [external]: upstream,
      });
      // Unrelated work on main does not bring the definition back.
      yield* git("checkout", "-q", "main");
      yield* commit({ "README.md": "Other work" });
      yield* git("checkout", "-q", "feature");
      yield* fs.remove(join(project, external));
      yield* commit(files);
      const { problems, reviews, unchecked } = yield* report(
        1,
        "--fail-on",
        "deploy",
      );
      expect(problems).toEqual([]);
      expect(unchecked).toEqual([]);
      expect(reviews).toContainEqual(
        expect.objectContaining({
          kind: "deploy",
          subject: "upstream",
          message: expect.stringContaining("Deploying is refused if it exists"),
        }),
      );
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("keeps a finished job whose external table is no longer defined", () =>
  Effect.gen(function* () {
    const external = "external/upstream.sql";
    const verify = "backfills/history/verify.sql";
    const { fs, project, commit, report } = yield* repository({
      [first]: events + "\n" + totals,
      [external]: events.replace("events", "upstream"),
      ...job("history", "events", "20260101000000_initial"),
      [verify]:
        "SELECT count() >= 0 AND {from:UInt64} < {to:UInt64} AS ok FROM upstream",
      "migrations/20260102000000_second/requires.json":
        '{"backfill":"history"}',
      [second]: "ALTER TABLE events ADD COLUMN a String;",
    });
    yield* fs.remove(join(project, external));
    // The table itself is still there.
    yield* commit({
      [verify]:
        "SELECT count() > 0 AND {from:UInt64} < {to:UInt64} AS ok FROM upstream",
    });
    expect((yield* report(0)).problems).toEqual([]);
    yield* fs.remove(join(project, "backfills"), { recursive: true });
    yield* commit({});
    expect((yield* report(1)).problems).toMatchObject([
      {
        subject: "20260102000000_second",
        message: expect.stringContaining("Restore backfills/history"),
      },
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("refuses a backfill whose destination already gets rows", () =>
  Effect.gen(function* () {
    const { commit, report } = yield* repository({
      [first]: events + "\n" + totals,
    });
    const { view, gate, wait, history, spec, refused, row, plain } = seeding();
    for (const file of [history[spec]!, plain])
      for (const insert of [row, "INSERT INTO events (id) VALUES (1);"]) {
        yield* commit({
          ...history,
          ...wait("history"),
          [spec]: file,
          [second]: view + "\n" + insert,
        });
        const bad = yield* report(1);
        expect(bad.problems).toMatchObject(
          refused("20260102000000_second/migration.sql#00000002"),
        );
        expect(kinds(bad.reviews)).toContainEqual(["backfill", "daily"]);
      }
    // An INSERT can also name the view.
    const into = yield* repository({
      [first]: [
        events,
        totals,
        view,
        "INSERT INTO daily (day, n) VALUES ('2026-01-01', 1);",
      ].join("\n"),
    });
    yield* into.commit({
      ...history,
      ...wait("history"),
      [spec]: plain,
      [second]: "ALTER TABLE events ADD COLUMN extra String;",
    });
    expect((yield* into.report(1)).problems).toMatchObject(
      refused("20260101000000_initial/migration.sql#00000004"),
    );
    yield* into.fs.remove(join(into.project, "backfills"), { recursive: true });
    yield* into.fs.remove(join(into.project, gate), {
      recursive: true,
    });
    yield* into.commit({
      [second]: `CREATE TABLE fresh (day Date, n UInt64) ENGINE = MergeTree ORDER BY day;
CREATE TABLE feed (day Date, n UInt64) ENGINE = MergeTree ORDER BY day;
CREATE TABLE rollup (day Date, n UInt64) ENGINE = MergeTree ORDER BY day;
CREATE MATERIALIZED VIEW input_mv TO feed AS SELECT day, n FROM fresh;
INSERT INTO input_mv (day, n) VALUES ('2026-01-01', 1);
CREATE MATERIALIZED VIEW output_mv TO rollup AS SELECT day, n FROM feed;`,
    });
    expect(kinds((yield* into.report(0)).reviews)).toEqual([
      ["backfill", "output_mv"],
    ]);
    // A table that gets the name of a dropped view is empty.
    const reused = (name: string) =>
      `DROP VIEW ${name};
CREATE TABLE ${name} (day Date, n UInt64) ENGINE = MergeTree ORDER BY day;`;
    yield* into.commit({
      ...job("reused", "events", "20260102000000_second"),
      "backfills/reused/backfill.json": plain.replace("totals", "daily"),
      "backfills/reused/backfill.sql": history[
        "backfills/history/backfill.sql"
      ]!.replace("totals", "daily"),
      ...wait("reused"),
      [second]: `${reused("daily")}
CREATE TABLE feed (day Date, n UInt64) ENGINE = MergeTree ORDER BY day;
CREATE TABLE rollup (day Date, n UInt64) ENGINE = MergeTree ORDER BY day;
CREATE MATERIALIZED VIEW input_mv TO feed AS SELECT day, n FROM totals;
INSERT INTO input_mv (day, n) VALUES ('2026-01-01', 1);
${reused("input_mv")}
CREATE MATERIALIZED VIEW output_mv TO rollup AS SELECT day, n FROM input_mv;`,
    });
    const empty = yield* into.report(0);
    expect(empty.problems).toEqual([]);
    expect(kinds(empty.reviews)).not.toContainEqual(["backfill", "output_mv"]);
    // On the base branch, that table can have rows by now.
    const deployed = yield* repository({
      [first]: [events, totals, view, reused("daily")].join("\n"),
    });
    yield* deployed.commit({
      [second]: `CREATE TABLE rollup (day Date, n UInt64) ENGINE = MergeTree ORDER BY day;
CREATE MATERIALIZED VIEW output_mv TO rollup AS SELECT day, n FROM daily;`,
    });
    expect(kinds((yield* deployed.report(0)).reviews)).toEqual([
      ["backfill", "output_mv"],
    ]);
    // Rows that the source got before the view, or the destination after the
    // job, are fine.
    yield* commit({
      [second]: "INSERT INTO events (id) VALUES (1);\n" + view,
      [gate + "migration.sql"]: row,
    });
    expect((yield* report(0)).problems).toEqual([]);
    // So is a destination that was replaced.
    yield* commit({
      [second]: `CREATE TABLE seed (day Date, n UInt64) ENGINE = MergeTree ORDER BY day;
INSERT INTO seed VALUES ('2026-01-01', 1);
DROP TABLE seed;
${view}`,
    });
    expect((yield* report(0)).problems).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("leaves it to the database whether an older job can run", () =>
  Effect.gen(function* () {
    const { view, gate, wait, history, spec, row, draft } = seeding();
    const versioned = {
      ...history,
      [spec]: history[spec]!.replace('"requires":"20260102000000_second",', ""),
    };
    const waiting = wait("history");
    const arrive = "INSERT INTO events (id) VALUES (1);";
    const cases = [
      // A migration writes to its destination, before or on this branch.
      [events + "\n" + totals, { [second]: row, ...waiting }],
      [[events, totals, row].join("\n"), waiting],
      // It copies a column that this branch drops.
      [
        events
          .replace("id UInt32", "key UInt32, id UInt32")
          .replace("BY id", "BY key") +
          "\n" +
          totals,
        { [second]: "ALTER TABLE events DROP COLUMN id;", ...waiting },
      ],
      // Rows arrive after it can have run, and before the view.
      [events + "\n" + totals, { [second]: arrive + "\n" + view }],
    ] as const;
    for (const [i, [base, changes]] of cases.entries()) {
      const { commit, report } = yield* repository({
        [first]: base,
        ...(i % 2 ? versioned : draft),
      });
      yield* commit(changes);
      const result = yield* report(0, "--fail-on", "backfill");
      expect(result.unchecked).toEqual([unknownRun]);
      expect(JSON.stringify(result.reviews)).not.toContain("history");
    }
    // Without any of that, it still works.
    const plain = yield* repository({
      [first]: events + "\n" + totals,
      ...draft,
    });
    yield* plain.commit({ ...waiting, [gate + "migration.sql"]: view });
    const result = yield* plain.report(0, "--fail-on", "backfill");
    expect(result.unchecked).toEqual([]);
    expect(kinds(result.reviews)).toEqual([["deploy", "daily"]]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("refuses a job that could not run on the base branch either", () =>
  Effect.gen(function* () {
    const { wait, history, spec, refused, row, free, draft } = seeding();
    const base = { [first]: events + "\n" + totals };
    const sql = "backfills/history/backfill.sql";
    // The branch corrects or completes these.
    const drafts: Record<string, string>[] = [
      { ...draft, [spec]: JSON.stringify({ ...free, batchSize: 0 }) },
      { [sql]: history[sql]! },
    ];
    for (const files of drafts) {
      const { commit, report } = yield* repository({ ...base, ...files });
      yield* commit({ ...draft, [second]: row, ...wait("history") });
      expect((yield* report(1)).problems).toMatchObject(
        refused("20260102000000_second/migration.sql"),
      );
    }
    const broken = yield* repository({
      ...base,
      ...draft,
      [sql]: draft[sql]!.replace("count()", "max(gone)"),
    });
    yield* broken.commit(wait("history"));
    expect((yield* broken.report(1)).problems).toMatchObject([
      { details: [expect.stringContaining("backfill.sql is not valid")] },
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("refuses a job for which an earlier run does not help", () =>
  Effect.gen(function* () {
    const { gate, wait, history, spec, refused, row } = seeding();
    const verify = "backfills/history/verify.sql";
    const files: Record<string, string> = {
      [first]: events + "\n" + totals,
      ...history,
      [spec]: history[spec]!.replace('"requires":"20260102000000_second",', ""),
    };
    const waiting = wait("history");
    const last = "migrations/20260104000000_last/";
    const cases: [Record<string, string>, Record<string, string>, unknown][] = [
      // Its verification never worked.
      [
        {
          [verify]:
            "SELECT max(gone) > 0 AND {from:UInt64} < {to:UInt64} AS ok FROM totals",
        },
        { [second]: row },
        [{ details: [expect.stringContaining("verify.sql is not valid")] }],
      ],
      // The migration that it requires is new.
      [
        { [spec]: history[spec]!.replace('"column":"id"', '"column":"size"') },
        { [second]: row },
        refused("20260102000000_second/migration.sql"),
      ],
      // So did the migration that it requires.
      [
        {
          "migrations/20260101500000_seed/migration.sql": row,
          [spec]: files[spec]!.replace(
            '"column":"id"',
            '"column":"size"',
          ).replace("{", '{"requires":"20260101500000_seed",'),
        },
        {},
        refused("20260101500000_seed/migration.sql"),
      ],
      // Its table was replaced.
      [
        {},
        { [second]: ["DROP TABLE totals;", totals, row].join("\n") },
        refused("20260102000000_second/migration.sql#00000003"),
      ],
      // No run fits both statements that wait for it.
      [
        {},
        {
          [second]: row,
          [gate + "migration.sql"]:
            "ALTER TABLE events MODIFY COLUMN size UInt64;",
          [last + "requires.json"]: '{"backfill":"history"}',
          [last + "migration.sql"]: "ALTER TABLE events ADD COLUMN b String;",
        },
        [{ details: [expect.stringContaining("range column")] }],
      ],
    ];
    for (const [base, changes, problems] of cases) {
      const { commit, report } = yield* repository({
        ...files,
        // The range column is not in the sorting key, so its type can change.
        [spec]: files[spec]!.replace('"column":"id"', '"column":"size"'),
        "backfills/history/backfill.sql": history[
          "backfills/history/backfill.sql"
        ]!.replaceAll("id ", "size "),
        ...base,
      });
      yield* commit({ ...waiting, ...changes });
      expect((yield* report(1)).problems).toMatchObject(problems as object[]);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("verifies a finished job again only when its tables changed", () =>
  Effect.gen(function* () {
    const gate = '{"backfill":"history"}';
    const { commit, report } = yield* repository({
      [first]: [events, totals, events.replace("events", "aux")].join("\n"),
      ...job("history", "events", "20260101000000_initial"),
      "backfills/history/verify.sql":
        "SELECT count() >= 0 AND {from:UInt64} < {to:UInt64} AS ok FROM aux",
      "migrations/20260102000000_second/requires.json": gate,
      [second]: "ALTER TABLE events ADD COLUMN a String;",
      "migrations/20260103000000_third/requires.json": gate,
      "migrations/20260103000000_third/migration.sql":
        "CREATE TABLE other (id UInt64) ENGINE = MergeTree ORDER BY id;",
    });
    const drop = "migrations/20260104000000_drop/migration.sql";
    yield* commit({
      [drop]: "DROP TABLE aux;",
      "migrations/20260105000000_wait/requires.json": gate,
      "migrations/20260105000000_wait/migration.sql":
        "ALTER TABLE other ADD COLUMN b String;",
    });
    expect((yield* report(0)).problems).toEqual([]);
    yield* commit({
      [drop]: "DROP TABLE aux;\nALTER TABLE events ADD COLUMN c String;",
    });
    expect((yield* report(1)).problems).toMatchObject([
      { details: [expect.stringContaining("verify.sql is not valid")] },
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("reviews SQL that Clickbox can analyse and not deploy", () =>
  Effect.gen(function* () {
    const replicated = events.replace(
      "MergeTree",
      "ReplicatedMergeTree('/tables/events', 'one')",
    );
    const { commit, report, git } = yield* repository({ [first]: replicated });
    yield* commit({ [second]: "ALTER TABLE events DROP COLUMN note;" });
    const result = yield* report(1, "--fail-on", "data-loss");
    expect(result.problems).toEqual([]);
    expect(kinds(result.reviews)).toEqual([["data-loss", "events.note"]]);
    expect(result.unchecked).toMatchObject([
      { part: "Deployment", failed: false },
    ]);
    // Something else deploys this project, so another one is fine. A view
    // still says when it runs.
    yield* commit({
      [second]:
        replicated.replaceAll("events", "copies") +
        "\nCREATE MATERIALIZED VIEW often REFRESH EVERY 1 HOUR APPEND TO copies AS SELECT * FROM events;",
    });
    const often = yield* report(1, "--fail-on", "deploy");
    expect(often.problems).toEqual([]);
    expect(kinds(often.reviews)).toEqual([["deploy", "often"]]);
    // A new one is a problem of this branch.
    const plain = yield* repository();
    yield* plain.commit({ [second]: replicated.replace("events", "copies") });
    expect((yield* plain.report(1)).problems).toMatchObject([
      { kind: "migration", message: "cannot be deployed by Clickbox." },
    ]);
    // Unless the base branch has it by now.
    yield* plain.git("checkout", "-q", "main");
    yield* plain.commit({ "README.md": "Other work" });
    yield* plain.commit({ [second]: replicated.replace("events", "copies") });
    yield* plain.git("checkout", "-q", "feature");
    expect(yield* plain.report(0)).toMatchObject({
      problems: [],
      unchecked: [{ part: "Deployment", failed: false }],
    });
    // Deploying refuses other statements under the name of a baseline.
    const adopted = yield* repository();
    yield* adopted.commit({
      "migrations/20260102000000_adopt/migration.sql":
        "ALTER TABLE events ADD COLUMN x UInt32;",
    });
    expect((yield* adopted.report(1)).problems).toMatchObject([
      { kind: "migration", message: "cannot be deployed by Clickbox." },
    ]);
    // A database is recognized by the project ID.
    yield* git("rm", "-q", "migrations/.clickbox.json");
    yield* commit({});
    expect(kinds((yield* report(1)).problems)).toEqual([
      ["history", ".clickbox.json"],
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("compares the project ID with the one that main has now", () =>
  Effect.gen(function* () {
    // Two branches can both start a project. Only one ID can stay.
    const both = yield* repository({ "README.md": "No tables yet" });
    yield* both.git("checkout", "-q", "main");
    yield* both.git("rm", "-q", "migrations/.clickbox.json");
    yield* both.commit({});
    yield* both.git("checkout", "-q", "-b", "start");
    yield* both.commit({
      [first]: events,
      "migrations/.clickbox.json": projectId,
    });
    yield* both.git("checkout", "-q", "main");
    yield* both.commit({
      [first]: events,
      "migrations/.clickbox.json": projectId.replaceAll("1111-", "2222-"),
    });
    yield* both.git("checkout", "-q", "start");
    expect((yield* both.report(1)).problems).toMatchObject([
      {
        kind: "history",
        subject: ".clickbox.json",
        message: expect.stringContaining("not the one on the base branch"),
      },
    ]);
    yield* both.git("checkout", "-q", "main", "--", "migrations");
    yield* both.commit({});
    expect((yield* both.report(0)).problems).toEqual([]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("deploys nothing for a project without an ID", () =>
  Effect.gen(function* () {
    const replicated = events.replace(
      "MergeTree",
      "ReplicatedMergeTree('/tables/events', 'one')",
    );
    // A project without an ID is not deployed by Clickbox either.
    const bare = yield* repository();
    yield* bare.git("checkout", "-q", "main");
    yield* bare.git("rm", "-q", "migrations/.clickbox.json");
    yield* bare.commit({});
    yield* bare.git("checkout", "-q", "-b", "next");
    yield* bare.commit({ [second]: replicated.replace("events", "copies") });
    expect((yield* bare.report(0)).unchecked).toMatchObject([
      { part: "Deployment", failed: false },
      { part: "Deployment", failed: false },
    ]);
    // It can still repair a migration.
    yield* bare.git("checkout", "-q", "main");
    yield* bare.commit({ [second]: "ALTER TABLE (" });
    yield* bare.git("checkout", "-q", "-b", "fix");
    yield* bare.commit({
      [second]: "ALTER TABLE events ADD COLUMN x UInt32;",
    });
    expect(yield* bare.report(0)).toMatchObject({ problems: [] });
    // Also when that is its only one.
    yield* bare.git("checkout", "-q", "main");
    yield* bare.git("rm", "-q", second);
    yield* bare.commit({ [first]: "ALTER TABLE (" });
    yield* bare.git("checkout", "-q", "-b", "only");
    yield* bare.commit({ [first]: events + "\n" + totals });
    expect(yield* bare.report(0)).toMatchObject({ problems: [] });
    // Main can get its ID later, and the branch another one.
    yield* bare.git("checkout", "-q", "main");
    yield* bare.commit({ [first]: events });
    yield* bare.git("checkout", "-q", "-b", "other");
    yield* bare.commit({
      "migrations/.clickbox.json": projectId.replaceAll("1111-", "2222-"),
    });
    yield* bare.git("checkout", "-q", "main");
    yield* bare.commit({ "migrations/.clickbox.json": projectId });
    yield* bare.git("checkout", "-q", "other");
    expect((yield* bare.report(1)).problems).toMatchObject([
      { message: expect.stringContaining("not the one on the base branch") },
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("keeps legacy migrations without a project ID", () =>
  Effect.gen(function* () {
    // Legacy files need no ID until the current format joins them.
    const legacy = yield* repository({
      "migrations/20260101000000_initial/001_events.sql": events,
    });
    yield* legacy.git("checkout", "-q", "main");
    yield* legacy.git("rm", "-q", "migrations/.clickbox.json");
    yield* legacy.commit({});
    yield* legacy.git("checkout", "-q", "-b", "next");
    yield* legacy.commit({
      "migrations/20260102000000_second/001_add.sql":
        "ALTER TABLE events ADD COLUMN x UInt32;",
    });
    yield* legacy.report(0);
    yield* legacy.commit({
      "migrations/20260103000000_third/migration.sql":
        "ALTER TABLE events ADD COLUMN y UInt32;",
    });
    expect((yield* legacy.report(1)).problems).toMatchObject([
      { kind: "migration", message: expect.stringContaining("001_name.sql") },
    ]);
    // An ID would start another journal, also when it comes with a repair.
    yield* legacy.commit({ "migrations/.clickbox.json": projectId });
    expect(kinds((yield* legacy.report(1)).problems)).toEqual([
      ["history", ".clickbox.json"],
    ]);
    yield* legacy.git("checkout", "-q", "main");
    yield* legacy.commit({ [second]: "ALTER TABLE (" });
    yield* legacy.git("checkout", "-q", "-b", "fix");
    yield* legacy.commit({
      "migrations/.clickbox.json": projectId,
      [second]: "ALTER TABLE events ADD COLUMN x UInt32;",
    });
    expect(kinds((yield* legacy.report(1)).problems)).toEqual([
      ["history", ".clickbox.json"],
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("follows a query to a directory that only the branch selects", () =>
  Effect.gen(function* () {
    const select = (directory: string) => ({
      "tsconfig.json": mapper({}, { include: [directory + "/**/*.sql"] }),
    });
    const { commit, report, git } = yield* repository({
      [first]: events,
      "queries/read.sql": "SELECT size FROM events",
      "queries/tab\there.sql": "SELECT id FROM events",
      ...select("queries"),
    });
    yield* git("mv", "queries", "src");
    yield* commit({
      ...select("src"),
      // Only one of them can be the old query.
      "src/copy.sql": "SELECT size FROM events",
      [second]: "ALTER TABLE events MODIFY COLUMN size UInt64;",
    });
    const result = yield* report(1, "--fail-on", "contract");
    expect(result.reviews.filter((r) => r.kind === "contract")).toHaveLength(1);
    expect(result.queries).toMatchObject({ added: 1, removed: 0, changed: 1 });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("expects rows in a newly described external table", () =>
  Effect.gen(function* () {
    const { commit, report } = yield* repository();
    yield* commit({
      "external/old.sql":
        "CREATE TABLE old (day Date) ENGINE = MergeTree ORDER BY day;",
      "migrations/20260102000000_view/migration.sql":
        "CREATE MATERIALIZED VIEW daily TO totals AS SELECT day, count() AS n FROM old GROUP BY day;",
    });
    const result = yield* report(1, "--fail-on", "backfill");
    expect(result.problems).toEqual([]);
    expect(kinds(result.reviews)).toEqual([["backfill", "daily"]]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("knows when a backfill job runs and which tables it fills", () =>
  Effect.gen(function* () {
    const view = (name: string, to: string, query: string) =>
      `CREATE MATERIALIZED VIEW ${name} TO ${to} AS ${query};`;
    const count = "SELECT day, count() AS n FROM events GROUP BY day";
    const next = "migrations/20260103000000_next/";
    const replace = `DROP TABLE totals;
${totals}
${view("fresh", "totals", count)}`;
    const { commit, report } = yield* repository({ [first]: events });
    const history = job("history", "events");
    yield* commit({
      "migrations/20260102000000_change/migration.sql":
        totals + "\n" + view("daily", "totals", count),
      ...history,
      [next + "requires.json"]: '{"backfill":"history"}',
      [next + "migration.sql"]: `${totals.replace("totals", "archive")}
${view("archiver", "archive", "SELECT day, n FROM totals")}`,
    });
    // The job has filled totals before the second view exists.
    const chained = yield* report(1, "--fail-on", "backfill");
    expect(chained.problems).toEqual([]);
    expect(kinds(chained.reviews)).toEqual([
      ["deploy", "daily"],
      ["backfill", "archiver"],
    ]);
    // It filled the table that is replaced here, not the new one.
    const after = "migrations/20260104000000_after/migration.sql";
    yield* commit({
      [next + "migration.sql"]: "DROP VIEW daily;",
      [after]: replace,
    });
    const replaced = yield* report(1, "--fail-on", "backfill");
    expect(replaced.problems).toEqual([]);
    expect(kinds(replaced.reviews)).toContainEqual(["backfill", "fresh"]);
    // Deploying asks for the job again before each statement that waits.
    yield* commit({
      [next + "migration.sql"]: "DROP VIEW daily;\n" + replace,
      [after]: "CREATE TABLE other (id UInt8) ENGINE = Memory;",
    });
    expect((yield* report(1)).problems).toMatchObject([
      { details: [expect.stringContaining("removes or replaces a table")] },
    ]);
    // It is too early for a row that arrives before the view.
    yield* commit({
      "migrations/20260102000000_change/migration.sql": totals,
      [next + "migration.sql"]:
        "INSERT INTO events VALUES (1, '2026-01-01', 1, 'a');\n" +
        view("late", "totals", count),
    });
    const late = yield* report(1, "--fail-on", "backfill");
    expect(late.problems).toEqual([]);
    expect(kinds(late.reviews)).toEqual([["backfill", "late"]]);
    // This query cannot run in parallel.
    const file = "backfills/history/backfill.json";
    yield* commit({
      [file]: history[file]!.replace("{", '{"concurrency":2,'),
    });
    expect((yield* report(1)).problems).toMatchObject([
      { kind: "migration", details: [expect.stringContaining("Parallel")] },
    ]);
    // Nothing can run a job with empty batches.
    yield* commit({
      [file]: history[file]!.replace('"batchSize":5', '"batchSize":0'),
    });
    expect((yield* report(1)).problems).toMatchObject([
      { kind: "migration", details: [expect.stringContaining("batchSize")] },
    ]);

    // This job can have finished before the branch.
    const old = yield* repository({
      [first]: events + "\n" + totals,
      ...job("history", "events", "20260101000000_initial"),
    });
    yield* old.commit({ [second]: view("fresh", "totals", count) });
    yield* old.report(0, "--fail-on", "backfill");
    yield* old.commit({ [second]: replace });
    const lost = yield* old.report(0, "--fail-on", "backfill");
    expect(lost.unchecked).toEqual([unknownRun]);
    expect(kinds(lost.reviews)).toEqual([["data-loss", "totals"]]);
    // Waiting for it now does not make it run again.
    yield* old.commit({
      [second]: "INSERT INTO events VALUES (1, '2026-01-01', 1, 'a');",
      [next + "requires.json"]: '{"backfill":"history"}',
      [next + "migration.sql"]: view("fresh", "totals", count),
    });
    const waits = yield* old.report(0, "--fail-on", "backfill");
    expect(waits.problems).toEqual([]);
    expect(waits.unchecked).toEqual([unknownRun]);
    expect(waits.reviews).toEqual([]);
    // Deploying the second of these refuses the replaced destination.
    yield* old.commit({
      [second]: `CREATE MATERIALIZED VIEW hourly REFRESH EVERY 1 HOUR TO totals AS ${count};`,
      "migrations/20260102000000_second/requires.json":
        '{"backfill":"history"}',
      [next + "migration.sql"]: "ALTER TABLE events ADD COLUMN more UInt32;",
    });
    expect((yield* old.report(1)).problems).toContainEqual(
      expect.objectContaining({
        kind: "migration",
        details: [expect.stringContaining("replaces totals")],
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("accepts the jobs that backfill create writes", () =>
  Effect.gen(function* () {
    const { commit, report, project } = yield* repository();
    const jobs = {
      // The format of the first release, and version 2.
      single: ["id, count() AS n", "id UInt32, n UInt64", "MergeTree"],
      several: [
        "id, day, count() AS n, sum(size) AS total, max(note) AS last",
        "id UInt32, day Date, n UInt64, total UInt64, last String",
        "MergeTree",
      ],
      // Without a count, the check skips empty groups.
      summed: [
        "id, note, sum(size) AS total",
        "id UInt32, note String, total UInt64",
        "SummingMergeTree",
      ],
      states: [
        "id, count() AS n, avgState(size) AS mean, uniqExactState(note) AS notes",
        "id UInt32, n SimpleAggregateFunction(sum, UInt64), mean AggregateFunction(avg, UInt32), notes AggregateFunction(uniqExact, String)",
        "AggregatingMergeTree",
      ],
    } as const;
    const keys = {
      single: "id",
      several: "id, day",
      summed: "id, note",
      states: "id",
    };
    const names = ["single", "several", "summed", "states"] as const;
    yield* commit({
      [second]: names
        .map((name) => {
          const [query, columns, engine] = jobs[name];
          return `CREATE TABLE ${name} (${columns}) ENGINE = ${engine} ORDER BY (${keys[name]});
CREATE MATERIALIZED VIEW ${name}_mv TO ${name} AS SELECT ${query} FROM events GROUP BY ${keys[name]};`;
        })
        .join("\n"),
    });
    expect(kinds((yield* report(1, "--fail-on", "backfill")).reviews)).toEqual(
      names.map((name) => ["backfill", name + "_mv"]),
    );
    for (const name of names) {
      const created = yield* capture(
        process.execPath,
        [
          cli,
          ...`backfill create ${name} --view ${name}_mv --range-column id --from 0 --to 10 --batch-size 5`.split(
            " ",
          ),
        ],
        project,
      );
      expect(created.status, created.stdout + created.stderr).toBe(0);
    }
    // A migration that waits for a job makes the report check its SQL.
    yield* commit(
      Object.fromEntries(
        names.flatMap((name, i) => {
          const gated = `migrations/2026010${i + 3}000000_after_${name}/`;
          return [
            [
              gated + "migration.sql",
              `ALTER TABLE ${name} ADD COLUMN more UInt32;`,
            ],
            [gated + "requires.json", JSON.stringify({ backfill: name })],
          ];
        }),
      ),
    );
    const covered = yield* report(0, "--fail-on", "backfill");
    expect(covered.problems).toEqual([]);
    expect(covered.unchecked).toEqual([]);
    expect(kinds(covered.reviews)).toEqual(
      names.map((name) => ["deploy", name + "_mv"]),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("compares the states that views write with their destinations", () =>
  Effect.gen(function* () {
    const { commit, report } = yield* repository({
      [first]:
        "CREATE TABLE events (id UInt32, size UInt32, low LowCardinality(String), maybe Nullable(UInt32), label Enum8('Nullable' = 1, 'Nullable(' = 2), pair Tuple(isNullable UInt32)) ENGINE = MergeTree ORDER BY id;",
    });
    const state = (type: string) => `AggregateFunction(${type})`;
    const simple = (type: string) => `SimpleAggregateFunction(${type})`;
    // What a view writes, its destination, and the type in the report if they
    // differ.
    const views: [string, string, string?][] = [
      ["count()", simple("sum, UInt64")],
      ["max(size)", simple("max, UInt32")],
      ["groupUniqArray(size)", simple("groupUniqArrayArray, Array(UInt32)")],
      ["avgState(size)", state("avg, UInt32")],
      ["uniqState(size)", state("uniq, UInt32")],
      ["quantilesState(0.5, 0.9)(size)", state("quantiles(0.5, 0.9), UInt32")],
      ["argMaxState(low, size)", state("argMax, String, UInt32")],
      ["uniqExactState(size)", state("uniqExact, LowCardinality(UInt32)")],
      ["countState(size)", state("count")],
      ["countState()", state("count, UInt32")],
      ["countState(label)", state("count")],
      ["countState(pair)", state("count")],
      // ClickHouse accepts these too.
      [
        "quantileState(0.5)(size)",
        state("quantile(0.9), UInt32"),
        state("quantile(0.5), UInt32"),
      ],
      ["uniqState(size)", state("0, uniq, UInt32"), state("1, uniq, UInt32")],
      ["countState(maybe)", state("count"), state("count, Nullable(UInt32)")],
      [
        "toLowCardinality(max(low))",
        simple("max, String"),
        "LowCardinality(String)",
      ],
      ["max(size)", simple("max, UInt64"), "UInt32"],
      ["max(maybe)", simple("max, UInt32"), "Nullable(UInt32)"],
      ["max(size)", "UInt64", "UInt32"],
    ];
    yield* commit({
      [second]: views
        .map(
          ([sql, type], i) =>
            `CREATE TABLE t${i} (id UInt32, v ${type}) ENGINE = AggregatingMergeTree ORDER BY id SETTINGS allow_suspicious_low_cardinality_types = 1;
CREATE MATERIALIZED VIEW mv${i} TO t${i} AS SELECT id, ${sql} AS v FROM events GROUP BY id;`,
        )
        .join("\n"),
    });
    const { problems, reviews } = yield* report(0);
    expect(problems).toEqual([]);
    const found = reviews.filter((r) => r.kind === "view");
    expect(
      Object.fromEntries(found.map((r) => [r.subject, r.details])),
    ).toEqual(
      Object.fromEntries(
        // ClickHouse leaves out version 0.
        views.flatMap(([, type, written], i) =>
          written
            ? [
                [
                  "mv" + i,
                  [`v ${written} → ${type.replace("(0, ", "(")} destination`],
                ],
              ]
            : [],
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("explains why it cannot start", () =>
  Effect.gen(function* () {
    const { run, root, git } = yield* repository();
    const fails = Effect.fn(function* (args: string[], message: RegExp) {
      const result = yield* run(args);
      expect(result.status).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toMatch(message);
    });
    yield* fails([], /Pass --base <revision>/);
    yield* fails(["--base", "nope"], /Unknown revision nope/);
    yield* fails(["--base", "main", "--fail-on", "typo"], /Usage: clickbox ci/);
    yield* git("checkout", "-q", "--orphan", "unrelated");
    yield* git("commit", "-q", "-m", "Unrelated");
    yield* fails(["--base", "main"], /shares no history/);
    const clone = join(root, ".git", "shallow");
    yield* git("clone", "-q", "--depth=1", "file://" + root, clone);
    yield* fails(["-p", clone, "--base", "HEAD"], /shallow clone.*fetch-depth/);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("a query that was a seed file before is new", () =>
  Effect.gen(function* () {
    const { commit, report, git, fs, project } = yield* repository({
      [first]: events,
      "queries/ids.sql": "SELECT id FROM events",
      "seed/events.sql": "SELECT 1 AS id",
    });
    yield* fs.remove(join(project, "seed"), { recursive: true });
    yield* commit({ "queries/one.sql": "SELECT 1 AS id" });
    expect(yield* git("status", "--short")).toBe("");
    const { queries } = yield* report(0);
    expect(queries).toEqual({ checked: 2, added: 1, removed: 0, changed: 0 });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("a seed file is no query before the first migration either", () =>
  Effect.gen(function* () {
    const { commit, report, fs, project } = yield* repository({
      "tsconfig.json": mapper({}, { include: ["**/*.sql"] }),
      "seed/events.sql": "SELECT 1 AS id",
      "seed/users.sql": "SELECT 2 AS id",
    });
    yield* fs.remove(join(project, "seed/events.sql"));
    yield* commit({ [first]: events, "queries/one.sql": "SELECT 1 AS id" });
    const { queries } = yield* report(0);
    expect(queries).toEqual({ checked: 1, added: 1, removed: 0, changed: 0 });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("tells definitions apart by bytes that are not UTF-8", () =>
  Effect.gen(function* () {
    const view = (byte: string) =>
      `CREATE VIEW marked AS SELECT id, note = '\\x${byte}' AS found FROM events;`;
    const { commit, report, run } = yield* repository({
      [first]: `CREATE TABLE events (id UInt32, note String DEFAULT '\\xFF', \`v\\xFF\` UInt8, PROJECTION \`p\\xFE\` (SELECT id, note ORDER BY note)) ENGINE = MergeTree ORDER BY id;
${view("FF")}`,
      "queries/found.sql":
        "SELECT id, `v\\xFF` FROM events WHERE note = '\\xFF'",
    });
    yield* commit({
      [second]: `ALTER TABLE events MODIFY COLUMN note String DEFAULT '\\xFD';
ALTER TABLE events ADD PROJECTION \`q\\xFE\` (SELECT id ORDER BY id);
DROP VIEW marked;
${view("FE")}`,
    });
    const { problems, reviews, schema, unchecked } = yield* report(0);
    const advice = "MATERIALIZE PROJECTION `q\\xFE`";
    expect(JSON.stringify(reviews)).toContain(advice.replace("\\", "\\\\"));
    expect((yield* run(["--base", "main"])).stdout).toContain(advice);
    expect({ problems, unchecked }).toEqual({ problems: [], unchecked: [] });
    expect(kinds(reviews)).toEqual([
      ["deploy", "events.note"],
      ["deploy", "events"],
      ["deploy", "marked"],
    ]);
    expect(schema).toEqual([
      { name: "events", status: "changed" },
      { name: "marked", status: "changed" },
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("a branch can repair files that are not UTF-8", () =>
  Effect.gen(function* () {
    const { fs, project, git, commit, report } = yield* repository();
    const query = "queries/note.sql";
    const save = (text: string, encoding: "utf8" | "latin1") =>
      Effect.all([
        fs.writeFile(
          join(project, first),
          Buffer.from(
            events.replace("String)", `String DEFAULT '${text}')`) + totals,
            encoding,
          ),
        ),
        fs.writeFile(
          join(project, query),
          Buffer.from("SELECT note FROM events -- " + text, encoding),
        ),
      ]);
    // Comparing with a commit must not write through its links.
    const elsewhere = join(yield* fs.makeTempDirectoryScoped(), "rows.sql");
    yield* fs.writeFile(elsewhere, Buffer.of(0xff));
    yield* fs.makeDirectory(join(project, "seed"));
    yield* fs.symlink(elsewhere, join(project, "seed/rows.sql"));
    // An earlier version accepted these.
    yield* save("\xff", "latin1");
    const base = yield* commit({});
    yield* git("branch", "-f", "main");

    yield* commit({ "README.md": "Hello" });
    const refused = yield* report(1);
    expect(refused.problems).toMatchObject([
      {
        kind: "migration",
        details: [
          expect.stringContaining("migration.sql: The byte 0xFF at line 1"),
        ],
      },
      {
        kind: "query",
        subject: query,
        existing: true,
        details: [expect.stringContaining("0xFF at line 1, column 28")],
      },
    ]);

    // The text that ran has the checksum that databases recorded.
    yield* save("\uFFFD", "utf8");
    yield* commit({});
    const { problems, schema } = yield* report(0);
    expect(problems).toEqual([]);
    expect(schema).toEqual([]);
    expect([...(yield* fs.readFile(elsewhere))]).toEqual([0xff]);

    yield* git("reset", "-q", "--hard", base);
    yield* save("\\xFF", "utf8");
    yield* commit({});
    expect(kinds((yield* report(1)).problems)).toEqual([
      ["history", "20260101000000_initial"],
    ]);

    // A migration can be a link to a file with another kind of name.
    yield* git("checkout", "-q", "-B", "main", base);
    yield* save("\uFFFD", "utf8");
    const file = join(project, second);
    yield* fs.makeDirectory(dirname(file));
    yield* fs.symlink(".ddl", file);
    const link = (text: string) =>
      fs.writeFile(
        join(dirname(file), ".ddl"),
        Buffer.from(
          `ALTER TABLE events ADD COLUMN x String DEFAULT '${text}'`,
          text === "\xff" ? "latin1" : "utf8",
        ),
      );
    yield* link("\xff");
    yield* commit({});
    yield* git("checkout", "-q", "-b", "linked");
    yield* link("\uFFFD");
    yield* commit({
      "queries/read.sql": "SELECT toUInt64(id) AS id FROM events",
    });
    const linked = yield* report(1, "--fail-on", "contract");
    expect(linked).toMatchObject({ problems: [], schema: [] });
    expect(kinds(linked.reviews)).toEqual([["contract", "queries/read.sql"]]);

    // No migration waits for this one, and the byte is new in the other.
    const verify = "backfills/copy/verify.sql";
    yield* commit({ ...job("copy", "events"), [query]: "SELECT 1 -- \uFFFD" });
    yield* git("branch", "-f", "main");
    for (const name of [verify, query])
      yield* fs.writeFile(
        join(project, name),
        Buffer.from("SELECT 1 -- \xff", "latin1"),
      );
    yield* commit({});
    const added = yield* report(1);
    expect(added.problems).toEqual([
      expect.objectContaining({ kind: "migration", subject: verify }),
      expect.objectContaining({ kind: "query", subject: query }),
    ]);
    expect(added.problems[1]).not.toHaveProperty("existing");
  }).pipe(Effect.provide(NodeServices.layer)),
);
