import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { cli, root } from "./fixtures.ts";
import { database, emptyProject, serverTests } from "./server.ts";

// Every case starts from this applied history: a table, a destination and an
// incremental view between them. Two rows give restore something to keep.
const baseline = [
  "CREATE TABLE events (id UInt32, name String DEFAULT 'none', n UInt32, ts DateTime) ENGINE=MergeTree ORDER BY id",
  "CREATE TABLE totals (id UInt32, c UInt64) ENGINE=MergeTree ORDER BY id",
  "CREATE MATERIALIZED VIEW counts TO totals AS SELECT id, count() AS c FROM events GROUP BY id",
].join(";\n");
const seed =
  "INSERT INTO events (id, name, n, ts) VALUES (1, 'a', 10, '2026-01-01 00:00:00'), (2, 'b', 20, '2026-01-01 00:00:00')";
const marker = "CREATE TABLE marker (id UInt32) ENGINE=MergeTree ORDER BY id";

type Output = { readonly [key: string]: any };

// A drifted project, driven through the CLI. `cli` keeps the exit code and the
// JSON body of failed commands, which the shared exec fixture discards.
const drifted = Effect.fn("Drift.project")(function* (
  drift: readonly string[],
) {
  const project = yield* emptyProject;
  yield* project.addMigration("initial", baseline);
  yield* project.exec(["migrate", "apply"]);
  yield* project.command(seed);
  for (const sql of drift) yield* project.command(sql);
  const run = (args: readonly string[]) =>
    Effect.tryPromise({
      try: () =>
        promisify(execFile)(
          "node",
          [cli, ...args, project.migrations, "--json"],
          { cwd: root, env: { ...process.env, CLICKBOX_URL: project.url } },
        ),
      catch: (error) =>
        error as Error & { code?: number; stdout?: string; stderr?: string },
    }).pipe(
      Effect.result,
      Effect.map((result) => {
        const code = result._tag === "Success" ? 0 : result.failure.code;
        const stdout =
          result._tag === "Success"
            ? result.success.stdout
            : (result.failure.stdout ?? "");
        return { code, out: JSON.parse(stdout) as Output };
      }),
    );
  const ok = (args: readonly string[]) =>
    run(args).pipe(
      Effect.tap(({ code, out }) =>
        Effect.sync(() => expect(code, JSON.stringify(out)).toBe(0)),
      ),
      Effect.map(({ out }) => out),
    );
  const refused = (args: readonly string[]) =>
    run(args).pipe(
      Effect.tap(({ code, out }) =>
        Effect.sync(() => expect(code, JSON.stringify(out)).toBe(1)),
      ),
      Effect.map(({ out }) => out),
    );
  const exists = (table: string) =>
    project
      .rows("EXISTS TABLE " + table)
      .pipe(Effect.map((rows) => (rows[0] as { result: number }).result));
  // Apply one harmless pending migration. Returns its directory so a blocked
  // attempt can be set aside before reconciliation, which refuses pending work.
  const pending = Effect.fn("Drift.pending")(function* () {
    const name = yield* project.addMigration("pending", marker);
    return { name, result: yield* run(["migrate", "apply"]) };
  });
  const setAside = (name: string) =>
    project.fs.remove(join(project.migrations, name), { recursive: true });
  const clean = Effect.fn("Drift.clean")(function* () {
    expect(yield* run(["schema", "diff"])).toEqual({
      code: 0,
      out: { changes: [] },
    });
    const { name, result } = yield* pending();
    expect(result).toEqual({
      code: 0,
      out: { applied: [name + "/migration.sql"] },
    });
    expect(yield* exists("marker")).toBe(1);
  });
  return { ...project, run, ok, refused, exists, pending, setAside, clean };
});

type Project = Effect.Success<ReturnType<typeof drifted>>;
type Change = {
  readonly name: string;
  readonly change: "added" | "missing" | "changed";
  readonly before?: string | RegExp | null;
  readonly after?: string | RegExp | null;
};
// Either the command reconciles (with these extra flags) or it refuses.
type Outcome =
  | { readonly args: readonly string[]; readonly risks?: RegExp }
  | {
      readonly refused: RegExp;
      readonly code?: string;
      readonly args?: readonly string[];
    };
type Case = {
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

const fragment = (value: string | RegExp | null | undefined) =>
  value === null
    ? undefined
    : value instanceof RegExp
      ? expect.stringMatching(value)
      : value === undefined
        ? expect.anything()
        : expect.stringContaining(value);
const ids = (project: Project, sql: string) => project.rows(sql);

const cases: readonly Case[] = [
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
    accept: { refused: /^events: Unsupported table settings/ },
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
      refused: /^events: rebuild_required: /,
      code: "rebuild_required",
    },
    restore: {
      refused: /^events: rebuild_required: /,
      code: "rebuild_required",
    },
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
      args: ["--preserve-history", "--allow-destructive"],
      risks: /counts: view replacement/,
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
      "ALTER TABLE counts MODIFY QUERY SELECT id, count() AS c FROM events WHERE n > 0 GROUP BY id",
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

// Preview, then confirm with the same flags, as an operator would.
const reconcile = Effect.fn("Drift.reconcile")(function* (
  project: Project,
  action: "accept" | "restore",
  args: readonly string[],
  risks?: RegExp,
) {
  const preview = yield* project.ok(["schema", action, ...args]);
  expect(preview.sql.length).toBeGreaterThan(0);
  expect(preview.confirmation).toMatch(/^[0-9a-f]{20}$/);
  if (risks) expect(preview.risks.join("\n")).toMatch(risks);
  const done = yield* project.ok([
    "schema",
    action,
    ...args,
    "--confirm",
    preview.confirmation,
  ]);
  expect(done.sql).toEqual(preview.sql);
  expect(done.confirmation).toBeNull();
  return done;
});

const refusal = Effect.fn("Drift.refusal")(function* (
  project: Project,
  action: "accept" | "restore",
  outcome: Extract<Outcome, { refused: RegExp }>,
) {
  const out = yield* project.refused([
    "schema",
    action,
    ...(outcome.args ?? []),
  ]);
  expect(out.error).toMatch(outcome.refused);
  if (outcome.code) expect(out.code).toBe(outcome.code);
  // A refusal changes nothing: the drift is still reported.
  expect((yield* project.run(["schema", "diff"])).code).toBe(1);
});

serverTests("Drift kinds", (it) => {
  it.effect("restores consecutive leading columns with their defaults", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration(
        "initial",
        "CREATE TABLE leading (a UInt32, b String DEFAULT 'hello', id UInt32) ENGINE=MergeTree ORDER BY id",
      );
      yield* project.exec(["migrate", "apply"]);
      yield* project.command(
        "ALTER TABLE leading DROP COLUMN a, DROP COLUMN b",
      );
      const preview = yield* project.exec(["schema", "restore"]);
      expect(preview.sql).toEqual([
        "ALTER TABLE leading ADD COLUMN a UInt32 FIRST;",
        "ALTER TABLE leading ADD COLUMN b String DEFAULT 'hello' AFTER a;",
      ]);
      yield* project.exec([
        "schema",
        "restore",
        "--confirm",
        preview.confirmation,
      ]);
      yield* project.exec(["schema", "diff"]);
    }),
  );
  it.effect("restore never drops a drifted view's inner table", () =>
    Effect.gen(function* () {
      const project = yield* drifted([
        "DROP VIEW counts",
        "CREATE MATERIALIZED VIEW counts ENGINE=MergeTree ORDER BY id AS SELECT id, count() AS c FROM events GROUP BY id",
      ]);
      yield* project.command("INSERT INTO events (id) VALUES (3)");
      const result = yield* project.refused([
        "schema",
        "restore",
        "--preserve-history",
        "--allow-destructive",
      ]);
      expect(result.error).toMatch(/without an explicit TO table/);
      expect(yield* project.rows("SELECT id FROM counts")).toEqual([{ id: 3 }]);
    }),
  );
  for (const c of cases) {
    it.effect(c.name + ": diff names it, apply is blocked, accept", () =>
      Effect.gen(function* () {
        const project = yield* drifted(c.drift);
        const diff = yield* project.run(["schema", "diff"]);
        expect(diff.code).toBe(1);
        expect(diff.out).toEqual({
          changes: c.diff.map((d) => ({
            name: d.name,
            change: d.change,
            ...(d.change === "added" ? {} : { before: fragment(d.before) }),
            ...(d.after === null ? {} : { after: fragment(d.after) }),
          })),
        });
        const blocked = yield* project.pending();
        expect(blocked.result).toEqual({
          code: 1,
          out: {
            error:
              c.diff.map((d) => d.name).join(", ") +
              ": Managed schema drift. Run clickbox schema diff before deploying.",
          },
        });
        expect(yield* project.exists("marker")).toBe(0);
        yield* project.setAside(blocked.name);
        if ("refused" in c.accept) yield* refusal(project, "accept", c.accept);
        if (c.refusal) yield* c.refusal(project);
        if ("refused" in c.accept) return;
        const done = yield* reconcile(
          project,
          "accept",
          c.accept.args,
          c.accept.risks,
        );
        expect(done.path).toContain("_accept_drift/migration.sql");
        expect(done.guidance).toMatch(/^Update the definition in schema\//);
        yield* project.clean();
      }),
    );
    it.effect(c.name + ": restore", () =>
      Effect.gen(function* () {
        const project = yield* drifted(c.drift);
        if ("refused" in c.restore) {
          yield* refusal(project, "restore", c.restore);
          return;
        }
        yield* reconcile(project, "restore", c.restore.args, c.restore.risks);
        // Restore repairs the target without adding history.
        expect((yield* project.ok(["migrate", "status"])).applied).toBe(3);
        yield* project.clean();
        if (c.restored) yield* c.restored(project);
      }),
    );
  }

  it.effect(
    "a changed sorting key still requires a rebuild after accepting a replacement",
    () =>
      Effect.gen(function* () {
        const project = yield* drifted([
          "CREATE TABLE events_new (id UInt32, name String DEFAULT 'none', n UInt32, ts DateTime) ENGINE=MergeTree ORDER BY (n, id)",
          "INSERT INTO events_new SELECT * FROM events",
          "EXCHANGE TABLES events AND events_new",
          "DROP TABLE events_new",
        ]);
        const diff = yield* project.refused(["schema", "diff"]);
        expect(diff.changes).toEqual([
          {
            name: "events",
            change: "changed",
            before: expect.stringContaining("ORDER BY id SETTINGS"),
            after: expect.stringContaining("ORDER BY (n, id) SETTINGS"),
          },
          {
            name: "events",
            change: "replaced",
            before: expect.any(String),
            after: expect.any(String),
          },
        ]);
        const preview = yield* project.ok(["schema", "accept"]);
        yield* project.ok([
          "schema",
          "accept",
          "--confirm",
          preview.confirmation,
        ]);
        for (const action of ["accept", "restore"] as const)
          yield* refusal(project, action, {
            refused: /^events: rebuild_required: /,
            code: "rebuild_required",
          });
      }),
  );

  it.effect(
    "detects repeated replacements and accepts only the reviewed identity",
    () =>
      Effect.gen(function* () {
        const project = yield* drifted([]);
        const replace = Effect.gen(function* () {
          yield* project.command("CREATE TABLE replacement AS events");
          yield* project.command("EXCHANGE TABLES events AND replacement");
          yield* project.command("DROP TABLE replacement");
        });
        yield* replace;
        const diff = yield* project.refused(["schema", "diff"]);
        expect(diff.changes).toEqual([
          {
            name: "events",
            change: "replaced",
            before: expect.any(String),
            after: expect.any(String),
          },
        ]);
        expect(diff.changes[0].before).not.toBe(diff.changes[0].after);
        expect((yield* project.refused(["migrate", "plan"])).error).toMatch(
          /Managed schema drift/,
        );
        expect((yield* project.refused(["schema", "restore"])).error).toMatch(
          /Replaced managed table/,
        );
        const stale = yield* project.ok(["schema", "accept"]);
        yield* replace;
        expect(
          (yield* project.refused([
            "schema",
            "accept",
            "--confirm",
            stale.confirmation,
          ])).error,
        ).toMatch(/Stale approval/);
        for (let i = 0; i < 2; i++) {
          if (i) yield* replace;
          const preview = yield* project.ok(["schema", "accept"]);
          expect(preview.sql).toEqual([]);
          expect(preview.confirmation).toMatch(/^[0-9a-f]{20}$/);
          yield* project.ok([
            "schema",
            "accept",
            "--confirm",
            preview.confirmation,
          ]);
          yield* project.ok(["schema", "diff"]);
        }
        expect((yield* project.ok(["migrate", "status"])).applied).toBe(3);
        yield* project.clean();
      }),
  );
});

// A second database stands in for anything else on the server.
const neighbour = Effect.gen(function* () {
  const other = yield* database;
  const name = new URL(other.url).pathname.slice(1);
  const command = (query: string) =>
    Effect.tryPromise(() => other.client.command({ query }));
  return { name, command };
});

serverTests("Drift boundaries", (it) => {
  it.effect(
    "objects Clickbox does not manage never cause drift or block apply",
    () =>
      Effect.gen(function* () {
        const project = yield* drifted([
          "CREATE TABLE scratch (id UInt32) ENGINE=MergeTree ORDER BY id",
          "CREATE TABLE scratch_sink (id UInt32) ENGINE=Memory",
          "CREATE MATERIALIZED VIEW scratch_feed TO scratch_sink AS SELECT id FROM scratch",
          "CREATE VIEW scratch_view AS SELECT id FROM scratch",
        ]);
        const other = yield* neighbour;
        // Same names as the managed objects, different definitions.
        yield* other.command(
          `CREATE TABLE ${other.name}.events (id UInt64, extra String) ENGINE=MergeTree ORDER BY id`,
        );
        yield* other.command(
          `CREATE TABLE ${other.name}.totals (id UInt64) ENGINE=Memory`,
        );
        yield* other.command(
          `CREATE MATERIALIZED VIEW ${other.name}.counts TO ${other.name}.totals AS SELECT id FROM ${other.name}.events`,
        );
        yield* project.clean();
        yield* project.addMigration(
          "drop_n",
          "ALTER TABLE events DROP COLUMN n",
        );
        const plan = yield* project.ok(["migrate", "plan"]);
        yield* project.ok(["migrate", "apply", "--confirm", plan.confirmation]);
        expect(yield* project.run(["schema", "diff"])).toEqual({
          code: 0,
          out: { changes: [] },
        });
        for (const table of ["scratch", "scratch_sink", "scratch_feed"])
          expect(yield* project.exists(table)).toBe(1);
      }),
  );

  it.effect(
    "a materialized view in another database that writes into a managed table blocks apply and is named",
    () =>
      Effect.gen(function* () {
        const project = yield* drifted([]);
        const other = yield* neighbour;
        const target = new URL(project.url).pathname.slice(1);
        yield* other.command(
          `CREATE TABLE ${other.name}.src (id UInt32) ENGINE=MergeTree ORDER BY id`,
        );
        yield* other.command(
          `CREATE MATERIALIZED VIEW ${other.name}.feed TO ${target}.events AS SELECT id FROM ${other.name}.src`,
        );
        // Unmanaged and elsewhere, so not drift.
        expect((yield* project.run(["schema", "diff"])).out).toEqual({
          changes: [],
        });
        const name = yield* project.addMigration(
          "drop_n",
          "ALTER TABLE events DROP COLUMN n",
        );
        const message =
          name +
          "/migration.sql: Live dependency from " +
          other.name +
          ".feed writes into events.";
        expect((yield* project.refused(["migrate", "plan"])).error).toBe(
          message,
        );
        expect((yield* project.refused(["migrate", "apply"])).error).toBe(
          message,
        );
        expect(
          yield* project.rows(
            "SELECT name FROM system.columns WHERE database = currentDatabase() AND table = 'events' AND name = 'n'",
          ),
        ).toEqual([{ name: "n" }]);
      }),
  );

  // The server's own dependency columns list only the table that triggers a
  // view, so these reads come from the definition.
  it.effect.each([
    [
      "a join",
      "SELECT m.id AS id FROM raw AS m JOIN events AS e ON e.id = m.id",
    ],
    [
      "a subquery in WITH",
      "WITH known AS (SELECT id FROM events) SELECT id FROM raw WHERE id IN (SELECT id FROM known)",
    ],
    ["IN", "SELECT id FROM raw WHERE id IN events_ids"],
  ] as const)(
    "an unmanaged view that reads a table through %s blocks",
    ([, sql]) =>
      Effect.gen(function* () {
        const project = yield* drifted([]);
        const table = sql.includes("events_ids") ? "events_ids" : "events";
        if (table !== "events") {
          yield* project.addMigration(
            "ids",
            "CREATE TABLE events_ids (id UInt32) ENGINE=MergeTree ORDER BY id",
          );
          yield* project.exec(["migrate", "apply"]);
        } else {
          // Leave the unmanaged view as the only dependency.
          yield* project.addMigration("drop_counts", "DROP VIEW counts");
          const plan = yield* project.ok(["migrate", "plan"]);
          yield* project.ok([
            "migrate",
            "apply",
            "--confirm",
            plan.confirmation,
          ]);
        }
        yield* project.command(
          "CREATE TABLE raw (id UInt32) ENGINE=MergeTree ORDER BY id",
        );
        yield* project.command(
          "CREATE TABLE sink (id UInt32) ENGINE=MergeTree ORDER BY id",
        );
        yield* project.command(
          "CREATE MATERIALIZED VIEW feed TO sink AS " + sql,
        );
        // Only IN depends on the number of columns.
        const added = yield* project.addMigration(
          "add",
          "ALTER TABLE " + table + " ADD COLUMN extra UInt8",
        );
        if (table === "events_ids") {
          const widened = yield* project.refused(["migrate", "plan"]);
          expect(widened.error).toMatch(/feed uses IN events_ids, which fails/);
          yield* project.setAside(added);
        } else yield* project.exec(["migrate", "apply"]);
        yield* project.addMigration("drop", "DROP TABLE " + table);
        const result = yield* project.refused(["migrate", "plan"]);
        expect(result.error).toMatch(
          new RegExp("Live dependency from \\S+\\.feed reads " + table),
        );
        expect(yield* project.exists(table)).toBe(1);
      }),
  );

  // liveDependencies reads every materialized view on the server, including
  // those other tests create in parallel. Only views that write into this
  // database may block.
  it.effect(
    "a materialized view in another database that touches no managed table does not block",
    () =>
      Effect.gen(function* () {
        const project = yield* drifted([]);
        const other = yield* neighbour;
        yield* other.command(
          `CREATE TABLE ${other.name}.events (id UInt32, n UInt32) ENGINE=MergeTree ORDER BY id`,
        );
        yield* other.command(
          `CREATE TABLE ${other.name}.sink (id UInt32) ENGINE=Memory`,
        );
        yield* other.command(
          `CREATE MATERIALIZED VIEW ${other.name}.feed TO ${other.name}.sink AS SELECT id FROM ${other.name}.events`,
        );
        yield* other.command(
          `CREATE MATERIALIZED VIEW ${other.name}.inner_feed ENGINE=Memory AS SELECT n FROM ${other.name}.events`,
        );
        yield* project.addMigration(
          "drop_n",
          "ALTER TABLE events DROP COLUMN n",
        );
        const plan = yield* project.ok(["migrate", "plan"]);
        expect(
          (yield* project.ok([
            "migrate",
            "apply",
            "--confirm",
            plan.confirmation,
          ])).applied,
        ).toHaveLength(1);
      }),
  );
});
