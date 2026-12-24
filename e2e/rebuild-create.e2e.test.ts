import { readFileSync } from "node:fs";
import { rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createClient } from "@clickhouse/client";
import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { Database } from "@clickbox/core";
import { journalDdl } from "@clickbox/migrations/journal";
import { projectId } from "@clickbox/migrations/source";
import { reload } from "./backfill-jobs.ts";
import { cli, run } from "./fixtures.ts";
import { database, emptyProject, role, serverTests } from "./server.ts";

const guide = readFileSync(
  new URL("../docs/rebuilds.md", import.meta.url),
  "utf8",
);
const blocks = (language: string) =>
  [
    ...guide.matchAll(new RegExp("^```" + language + "\\n([^]*?)^```", "gm")),
  ].map((m) => m[1]!.trim());

const EVENTS =
  "CREATE TABLE events (id UInt32, tenant UInt32, day Date, name String DEFAULT 'none' CODEC(ZSTD(3)), INDEX by_name name TYPE bloom_filter GRANULARITY 1) ENGINE=MergeTree PARTITION BY toYYYYMM(day) ORDER BY id";
const WANTED = EVENTS.replace("ORDER BY id", "ORDER BY (tenant, id)");
const ROWS =
  "INSERT INTO events (id, tenant, day) SELECT number, number % 3, toDate('2026-11-20') + number FROM numbers(30)";
const project = Effect.fn("Test.project")(function* (
  before = EVENTS,
  desired: Record<string, string> = { events: WANTED },
  rows = ROWS,
) {
  const p = yield* emptyProject;
  yield* p.addMigration("initial", before);
  yield* p.exec(["migrate", "apply"]);
  if (rows) yield* p.command(rows);
  for (const [name, sql] of Object.entries(desired))
    yield* p.file(`schema/${name}.sql`, sql + ";\n");
  const cmd = (args: string[], failure?: RegExp) =>
    p.exec(args, failure) as Effect.Effect<any, unknown>;
  const text = (args: string[]) =>
    Effect.map(
      run(
        [process.execPath, cli, ...args, p.migrations],
        p.url,
        undefined,
        p.cwd,
      ),
      (r) => r!.stdout,
    );
  const apply = Effect.gen(function* () {
    const { confirmation } = yield* cmd(["migrate", "plan"]);
    return yield* text([
      "migrate",
      "apply",
      ...(confirmation ? ["--confirm", confirmation] : []),
    ]);
  });
  const count = (table: string) =>
    Effect.map(
      p.rows(`SELECT toUInt32(count()) AS n FROM ${table}`),
      (rows) => (rows as { n: number }[])[0]!.n,
    );
  return { ...p, cmd, text, apply, count };
});

serverTests("Rebuild create", (it) => {
  // The guide says to write out the queue before the copy. This is in the only
  // file that does so, because it writes out the queue of all tests.
  it.effect("loses rows that are still queued when two tables swap", () =>
    Effect.gen(function* () {
      const { db: layer, client } = yield* database;
      const db = yield* Effect.provide(Database, layer);
      const flush = db.command("SYSTEM FLUSH ASYNC INSERT QUEUE");
      const send = (value: number) =>
        Effect.promise(() =>
          client.command({
            query: `INSERT INTO t VALUES (${value})`,
            clickhouse_settings: {
              async_insert: 1,
              wait_for_async_insert: 0,
              async_insert_use_adaptive_busy_timeout: 0,
              async_insert_busy_timeout_min_ms: 60_000,
              async_insert_busy_timeout_max_ms: 60_000,
            },
          }),
        );
      for (const table of ["t", "t_new"])
        yield* db.command(
          `CREATE TABLE ${table} (id UInt32) ENGINE=MergeTree ORDER BY id`,
        );
      yield* send(1);
      yield* flush;
      expect(yield* db.rows("SELECT id FROM t")).toEqual([{ id: 1 }]);
      yield* send(2);
      yield* db.command("EXCHANGE TABLES t AND t_new");
      yield* Effect.ignore(flush);
      yield* db.command("SYSTEM FLUSH LOGS asynchronous_insert_log");
      // Both inserts have ended, so no row can arrive later.
      expect(
        yield* db.rows(
          "SELECT toString(status) AS status FROM system.asynchronous_insert_log WHERE database = currentDatabase() ORDER BY event_time_microseconds",
        ),
      ).toEqual([{ status: "Ok" }, { status: "FlushError" }]);
      expect(yield* db.rows("SELECT id FROM t")).toEqual([]);
      expect(yield* db.rows("SELECT id FROM t_new")).toEqual([{ id: 1 }]);
    }),
  );

  it.effect("does what the guide says, with its own commands", () =>
    Effect.gen(function* () {
      const [definition] = blocks("sql schema/events\\.sql");
      const before = definition!.replace(
        "ORDER BY (tenant, id)",
        "ORDER BY id",
      );
      expect(before).not.toBe(definition);
      const p = yield* project(
        before.replace(/;$/, ""),
        { events: definition!.replace(/;$/, "") },
        ROWS,
      );
      const [timing, , flush, missing] = blocks("sql");
      for (const sql of timing!.split(/;\s*/).filter(Boolean))
        yield* sql.startsWith("SELECT") ? p.rows(sql) : p.command(sql);
      let old = "";
      let token = "";
      let last = "";
      const shell = (line: string, failure?: RegExp) =>
        Effect.gen(function* () {
          const words = line
            .replace("events_old_20261223150000", () => old)
            .replace("<token>", () => token)
            .split(" ");
          expect(words.slice(0, 2)).toEqual(["npx", "clickbox"]);
          const command = [process.execPath, cli, ...words.slice(2)] as const;
          const result = yield* run(command, p.url, failure, p.dir);
          if (failure || typeof result !== "object") return;
          last = result.stdout;
          old = /events_old_\d{14}/.exec(last)?.[0] ?? old;
          token = /pass --confirm (\w+)/.exec(last)?.[1] ?? token;
        });
      const lines = blocks("sh").flatMap((block) => block.split("\n"));
      expect(lines).toEqual([
        "npx clickbox rebuild create events",
        "npx clickbox migrate plan",
        "npx clickbox migrate apply",
        "npx clickbox rebuild run events --ingestion-paused",
        "npx clickbox rebuild status events",
        "npx clickbox migrate plan",
        "npx clickbox migrate apply --confirm <token>",
        "npx clickbox migrate generate drop_events_old --drop-table events_old_20261223150000 --allow-destructive",
        "npx clickbox migrate plan",
        "npx clickbox migrate apply --confirm <token>",
      ]);
      const next = (failure?: RegExp) => shell(lines.shift()!, failure);
      yield* next();
      expect(last).toContain("events holds 30 rows");
      expect(last).toMatch(/Created .*_rebuild_events\/migration\.sql/);
      yield* next();
      expect(last).toContain("Waiting for the copy of events");
      yield* next(
        /1 statements applied\. events holds 30 rows \(.* free\)\. Pause writes, then run clickbox rebuild run events --ingestion-paused\. Keep writes to events paused until clickbox migrate apply has swapped the tables\./,
      );
      yield* p.command(flush!);
      yield* next();
      expect(last).toContain("events · verified · 2/2 batches");
      yield* next();
      expect(last).toContain("events · verified");
      yield* next();
      yield* next();
      expect(last).toContain(
        `events has its new layout. Writes to it are safe again. The rebuild kept the old rows in ${old}.`,
      );
      expect(yield* p.count("events")).toBe(30);
      // Rows that came too late, which a view has counted already.
      yield* p.command("CREATE TABLE seen (n UInt64) ENGINE=Log");
      yield* p.command(
        "CREATE MATERIALIZED VIEW sees TO seen AS SELECT count() AS n FROM events",
      );
      const late = `INSERT INTO ${old} (id, tenant, day) VALUES (100, 1, '2026-11-20'), (101, 1, '2027-01-20')`;
      yield* p.command(late);
      // Also one more of a row that the new table has once.
      yield* p.command(`INSERT INTO ${old} SELECT * FROM ${old} WHERE id = 1`);
      // And one that came late and was deleted again.
      yield* p.command(
        `INSERT INTO ${old} (id, tenant, day) VALUES (102, 1, '2026-11-20')`,
      );
      yield* p.command(`DELETE FROM ${old} WHERE id = 102`);
      // In one session, as the guide says, so that the SET counts.
      const session = yield* Effect.acquireRelease(
        Effect.sync(() =>
          createClient({ url: p.url, session_id: crypto.randomUUID() }),
        ),
        (client) => Effect.promise(() => client.close()),
      );
      const recovery = missing!.split(/;\s*/).filter(Boolean);
      for (const sql of [
        `SET session_timezone = 'America/New_York', apply_deleted_mask = 0, additional_table_filters = {'${old}': 'id != 100'}`,
        ...recovery,
      ])
        yield* Effect.promise(() =>
          session.command({ query: sql.replace(/events_old_\d+/, old) }),
        );
      const zone = yield* Effect.promise(() =>
        session
          .query({
            query: "SELECT timezone() = serverTimezone() AS same",
            format: "JSONEachRow",
          })
          .then((r) => r.json()),
      );
      expect(zone).toEqual([{ same: 1 }]);
      expect(yield* p.count("events")).toBe(33);
      expect(yield* p.count("seen")).toBe(0);
      yield* p.command("DROP VIEW sees");
      yield* p.command("DROP TABLE seen");
      expect(yield* p.count(old)).toBe(33);
      expect(
        yield* p.rows(
          "SELECT sorting_key AS k FROM system.tables WHERE database=currentDatabase() AND name='events'",
        ),
      ).toEqual([{ k: "tenant, id" }]);
      // Nothing is left to change while the old table is there.
      yield* shell("npx clickbox migrate check");
      yield* shell("npx clickbox migrate generate nothing");
      expect(last).toContain("No schema changes");
      yield* next();
      yield* next();
      yield* next();
      expect(lines).toEqual([]);
      yield* shell("npx clickbox migrate check");
      yield* shell("npx clickbox schema diff");
      expect(last).toContain("No managed drift");
      expect(
        yield* p.rows(
          "SELECT name FROM system.tables WHERE database=currentDatabase()",
        ),
      ).toEqual([{ name: "events" }]);
    }),
  );

  it.effect("rebuilds twice, and push leaves the old tables alone", () =>
    Effect.gen(function* () {
      const p = yield* project();
      // schema/ has neither the dictionary nor the old tables.
      const names =
        "CREATE TABLE names (id UInt64, name String) ENGINE=MergeTree ORDER BY id;\n";
      yield* p.file("schema/names.sql", names);
      yield* p.addMigration(
        "names",
        names +
          "CREATE DICTIONARY d (id UInt64, name String) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'names')) LAYOUT(HASHED()) LIFETIME(300)",
      );
      yield* p.apply;
      const { old } = yield* p.cmd(["rebuild", "create", "events"]);
      yield* p.cmd(["migrate", "apply"], /1 statements applied/);
      yield* p.cmd(["rebuild", "run", "events", "--ingestion-paused"]);
      yield* p.apply;
      yield* p.file(
        "schema/events.sql",
        EVENTS.replace("id UInt32", "id UInt64") + ";\n",
      );
      const second = yield* p.cmd(["rebuild", "create", "events"]);
      yield* p.cmd(["migrate", "apply"], /1 statements applied/);
      yield* p.cmd(["rebuild", "run", "events", "--ingestion-paused"]);
      expect(yield* p.apply).toContain(second.old);
      expect(yield* p.count("events")).toBe(30);
      for (const table of [old, second.old])
        expect(yield* p.count(table)).toBe(30);
      expect(yield* p.cmd(["schema", "push"])).toMatchObject({ sql: [] });
      expect(yield* p.cmd(["schema", "diff"])).toMatchObject({ changes: [] });
      yield* p.cmd(["migrate", "check"]);
      // So does a rebase of a branch from before the rebuilds.
      const branch = "20200101000000_branch";
      const notes =
        "CREATE TABLE notes (id UInt32) ENGINE=MergeTree ORDER BY id;\n";
      yield* p.fs.makeDirectory(join(p.migrations, branch));
      yield* p.file(`migrations/${branch}/migration.sql`, notes);
      yield* p.file("schema/notes.sql", notes);
      const rebase = ["migrate", "rebase", branch];
      const { confirmation } = yield* p.cmd(rebase);
      yield* p.cmd([...rebase, "--confirm", confirmation]);
      yield* p.apply;
      expect(yield* p.count("notes")).toBe(0);
      expect(
        yield* p.rows(
          "SELECT name FROM system.dictionaries WHERE database=currentDatabase()",
        ),
      ).toEqual([{ name: "d" }]);
      // A change to the rebuilt table still works.
      yield* p.file(
        "schema/events.sql",
        EVENTS.replace("id UInt32", "id UInt64").replace("ZSTD(3)", "ZSTD(4)") +
          ";\n",
      );
      const { sql } = yield* p.cmd(["schema", "push"]);
      expect(sql).toEqual([
        "ALTER TABLE events MODIFY COLUMN name CODEC(ZSTD(4));",
      ]);
    }),
  );

  const indexed = (key: string) =>
    `CREATE TABLE events (id UInt32, tenant UInt32, day Date, INDEX by_day day TYPE minmax GRANULARITY 1, PROJECTION totals (SELECT tenant, count() GROUP BY tenant)) ENGINE=MergeTree ORDER BY ${key}`;
  const indexedProject = project(indexed("id"), {
    events: indexed("(tenant, id)"),
  });

  it.effect("rebuilds a table that has an index and a projection", () =>
    Effect.gen(function* () {
      const p = yield* indexedProject;
      // It changes no definition, so the rebuild has nothing to keep of it.
      yield* p.addMigration(
        "materialize",
        "ALTER TABLE events MATERIALIZE PROJECTION totals",
      );
      yield* p.apply;
      yield* p.cmd(["rebuild", "create", "events"]);
      yield* p.cmd(["migrate", "apply"], /1 statements applied/);
      yield* p.cmd(["rebuild", "run", "events", "--ingestion-paused"]);
      yield* p.apply;
      // The copy filled both.
      expect(
        yield* p.rows(
          "SELECT (SELECT toUInt32(sum(rows)) FROM system.projection_parts WHERE active AND database=currentDatabase() AND table='events' AND name='totals') AS groups, (SELECT data_uncompressed_bytes > 0 FROM system.data_skipping_indices WHERE database=currentDatabase() AND table='events' AND name='by_day') AS indexed",
        ),
      ).toEqual([{ groups: 3, indexed: 1 }]);
      expect(
        yield* p.rows(
          "SELECT tenant, toUInt32(count()) AS n FROM events GROUP BY tenant ORDER BY tenant SETTINGS force_optimize_projection = 1",
        ),
      ).toEqual([0, 1, 2].map((tenant) => ({ tenant, n: 10 })));
      yield* p.cmd(["migrate", "check"]);
      expect(yield* p.cmd(["schema", "diff"])).toMatchObject({ changes: [] });
    }),
  );

  // They change no definition, but they work on the table that has the name when
  // they run.
  it.effect("leaves MATERIALIZE and CLEAR PROJECTION where they are", () =>
    Effect.gen(function* () {
      const p = yield* indexedProject;
      const groups = (table: string) =>
        Effect.map(
          p.rows(
            `SELECT toUInt32(sum(rows)) AS n FROM system.projection_parts WHERE active AND database=currentDatabase() AND table='${table}' AND name='totals'`,
          ),
          (rows) => (rows as { n: number }[])[0]!.n,
        );
      yield* p.command("ALTER TABLE events CLEAR PROJECTION totals");
      yield* p.addMigration(
        "materialize",
        "ALTER TABLE events MATERIALIZE PROJECTION totals",
      );
      const { old } = yield* p.cmd(["rebuild", "create", "events"]);
      yield* p.addMigration(
        "zz_clear",
        "ALTER TABLE events CLEAR PROJECTION totals",
      );
      const { confirmation } = yield* p.cmd(["migrate", "plan"]);
      yield* p.cmd(
        ["migrate", "apply", "--confirm", confirmation],
        /2 statements applied/,
      );
      expect(yield* groups("events")).toBe(3);
      expect(
        yield* p.cmd(["rebuild", "run", "events", "--ingestion-paused"]),
      ).toMatchObject({ state: "verified" });
      yield* p.apply;
      expect(yield* groups("events")).toBe(0);
      expect(yield* groups(old)).toBe(3);
      expect(yield* p.count("events")).toBe(30);
      yield* p.cmd(["rebuild", "status", "events"], /sees no changes to it/);
      yield* p.cmd(["migrate", "check"]);
      expect(yield* p.cmd(["schema", "diff"])).toMatchObject({ changes: [] });
    }),
  );

  // The value of the partition key depends on the time zone of the server, and
  // rows stay in the partition that they were written to.
  const zoned = Effect.fn(function* (
    key: string,
    order: string,
    rows: number,
    after: (
      p: Effect.Success<ReturnType<typeof project>>,
    ) => Effect.Effect<unknown, unknown, any>,
  ) {
    const layout = (by: string) =>
      `CREATE TABLE events (id UInt64, b UInt64, ts DateTime) ENGINE=MergeTree PARTITION BY ${key} ORDER BY ${by}`;
    const p = yield* project(
      layout(order),
      { events: layout(`(b, ${order})`) },
      "",
    );
    yield* reload(p.url, "events", "America/New_York");
    // The first hours of 2025 in UTC are still 2024 in New York.
    yield* p.command(
      `INSERT INTO events SELECT number, 0, toDateTime('2025-01-01 00:00:00', 'UTC') + number % 36000 FROM numbers(${rows})`,
    );
    yield* after(p);
    yield* p.cmd(["rebuild", "create", "events"]);
    yield* p.cmd(["migrate", "apply"], /1 statements applied/);
    return p;
  });
  const copied = Effect.fn(function* (
    key: string,
    order: string,
    rows: number,
    total: number,
    after: Parameters<typeof zoned>[3] = (p) => reload(p.url, "events", "UTC"),
  ) {
    const p = yield* zoned(key, order, rows, after);
    const before = yield* p.count("events");
    expect(
      yield* p.cmd(["rebuild", "run", "events", "--ingestion-paused"]),
    ).toMatchObject({ state: "verified", total });
    yield* p.apply;
    expect(yield* p.count("events")).toBe(before);
  });
  it.effect("copies rows whose partition key has another value now", () =>
    Effect.gen(function* () {
      yield* copied("toYYYYMM(ts)", "id", 100_000, 1);
      yield* copied("(id % 2, toYYYYMM(ts))", "ts", 100_000, 1);
      // The table still has the time zone of the session that created it, and
      // the new one gets the time zone of the server.
      yield* copied("toYYYYMM(ts)", "id", 100_000, 1, () => Effect.void);
    }),
  );
  // Two ranges of the sorting key, but only of a column that is not in the
  // partition key. Otherwise ClickHouse looks in the wrong partitions.
  it.effect("copies such rows in ranges of another column", () =>
    copied("toYYYYMM(ts)", "id", 10_000_001, 2),
  );
  it.effect("copies such rows at once without another column", () =>
    copied("toYYYYMM(ts)", "ts", 10_000_001, 1),
  );
  // A merge can remove deleted rows at any time, so they do not count.
  it.effect("does not count deleted rows for the ranges", () =>
    copied("toYYYYMM(ts)", "id", 10_000_001, 1, (p) =>
      Effect.andThen(
        reload(p.url, "events", "UTC"),
        p.command("DELETE FROM events WHERE id < 5"),
      ),
    ),
  );
  it.effect("finds late rows of an earlier rebuild before the next one", () =>
    Effect.gen(function* () {
      const p = yield* project();
      const { old } = yield* p.cmd(["rebuild", "create", "events"]);
      yield* p.cmd(["migrate", "apply"], /1 statements applied/);
      yield* p.cmd(["rebuild", "run", "events", "--ingestion-paused"]);
      yield* p.apply;
      yield* p.file("schema/events.sql", EVENTS + ";\n");
      yield* p.cmd(["rebuild", "create", "events"]);
      const status = (failure: RegExp) =>
        p.cmd(["rebuild", "status", "events"], failure);
      yield* status(/Run clickbox migrate apply first/);
      yield* p.command(`INSERT INTO ${old} (id) VALUES (100)`);
      yield* status(/has changed since the copy, so rows can be missing/);
      // Nothing says that this table is unchanged if nobody can see it.
      yield* p.command(`DROP TABLE ${old}`);
      yield* status(/Clickbox cannot check events_old_/);
    }),
  );
  it.effect("copies a table with a column that is called _partition_id", () =>
    Effect.gen(function* () {
      for (const column of [
        "_partition_id String DEFAULT 'external'",
        "_partition_id String ALIAS 'external'",
        "_partition_value UInt8",
      ]) {
        const layout = (order: string) =>
          `CREATE TABLE events (id UInt32, tenant UInt32, day Date, ${column}) ENGINE=MergeTree PARTITION BY toYYYYMM(day) ORDER BY ${order}`;
        const p = yield* project(layout("id"), {
          events: layout("(tenant, id)"),
        }).pipe(
          // Newer servers do not create such a table.
          Effect.catchIf(
            (error) => String(error).includes("reserved for a virtual column"),
            () => Effect.undefined,
          ),
        );
        if (!p) return;
        yield* p.cmd(["rebuild", "create", "events"]);
        yield* p.cmd(["migrate", "apply"], /1 statements applied/);
        expect(
          yield* p.cmd(["rebuild", "run", "events", "--ingestion-paused"]),
        ).toMatchObject({ state: "verified", total: 1 });
        yield* p.apply;
        expect(yield* p.count("events")).toBe(30);
      }
    }),
  );
  it.effect("copies tables whose partition key is a tuple", () =>
    Effect.gen(function* () {
      for (const [key, total] of [
        ["tuple()", 1],
        ["tuple(id % 2)", 2],
        ["(id % 2, concat(')\u{1F600}', name))", 2],
      ] as const) {
        const layout = (order: string) =>
          `CREATE TABLE events (id UInt32, tenant UInt32, day Date, name String) ENGINE=MergeTree PARTITION BY ${key} ORDER BY ${order}`;
        const p = yield* project(layout("id"), {
          events: layout("(tenant, id)"),
        });
        yield* p.cmd(["rebuild", "create", "events"]);
        yield* p.cmd(["migrate", "apply"], /1 statements applied/);
        expect(
          yield* p.cmd(["rebuild", "run", "events", "--ingestion-paused"]),
        ).toMatchObject({ state: "verified", total });
        yield* p.apply;
        expect(yield* p.count("events")).toBe(30);
      }
    }),
  );
  it.effect("refuses a session with another time zone, before the pause", () =>
    Effect.gen(function* () {
      const rows =
        "INSERT INTO events SELECT number, 1735689600 + number FROM numbers(36000)";
      const p = yield* project(
        // The table has no time, and only the new one has partitions.
        "CREATE TABLE events (id UInt64, ts UInt32) ENGINE=MergeTree ORDER BY id",
        {
          events:
            "CREATE TABLE events (id UInt64, ts UInt32) ENGINE=MergeTree PARTITION BY toYYYYMM(toDateTime(ts)) ORDER BY (ts, id)",
        },
        rows,
      );
      const user = yield* role(p.url, [
        `ALL ON ${p.database}.*`,
        "SELECT, INSERT, CREATE TABLE, CREATE DATABASE ON clickbox.*",
        "SELECT ON system.*",
      ]);
      yield* p.command(
        `ALTER USER ${user.name} SETTINGS session_timezone = 'America/New_York'`,
      );
      const cmd = (args: string[], failure?: RegExp) =>
        run(
          [process.execPath, cli, ...args, p.migrations],
          user.url,
          failure,
          p.cwd,
        );
      const zone =
        /uses the time zone America\/New_York, and the server uses UTC/;
      yield* cmd(["rebuild", "create", "events"], zone);
      // Also an empty table, because it gets rows later.
      yield* p.command("TRUNCATE TABLE events");
      yield* cmd(["rebuild", "create", "events"], zone);
      const { path } = yield* p.cmd(["rebuild", "create", "events"]);
      yield* cmd(["migrate", "apply"], zone);
      yield* p.fs.remove(dirname(path), { recursive: true });
      yield* p.command(rows);
      yield* p.cmd(["rebuild", "create", "events"]);
      yield* cmd(["migrate", "apply"], zone);
      yield* p.cmd(["migrate", "apply"], /1 statements applied/);
      yield* cmd(["rebuild", "run", "events", "--ingestion-paused"], zone);
      // A restart creates the table again.
      yield* cmd(["rebuild", "restart", "events"], zone);
      yield* p.cmd(["rebuild", "run", "events", "--ingestion-paused"]);
      yield* p.apply;
      expect(yield* p.count("events")).toBe(36000);
    }),
  );

  it.effect("names no table that a later statement moved or dropped", () =>
    Effect.gen(function* () {
      const p = yield* project(EVENTS, { events: WANTED }, "");
      const { old, path } = yield* p.cmd(["rebuild", "create", "events"]);
      yield* p.addMigration("drop", `DROP TABLE ${old}`);
      yield* p.addMigration("move", "RENAME TABLE events TO archive");
      const done = yield* p.apply;
      const last = done.trim().split("\n").at(-1);
      expect(last).toBe(`Rebuild ${path.split("/").at(-2)} is done.`);
      const status = (failure: RegExp) =>
        p.cmd(["rebuild", "status", "events"], failure);
      yield* status(
        /A later .* renamed .* archive\. Clickbox cannot check the old table/,
      );
      yield* p.addMigration("again", EVENTS);
      yield* p.apply;
      yield* status(/renamed the table to archive\. Clickbox cannot check/);
    }),
  );
  it.effect("names the old table where a later statement put it", () =>
    Effect.gen(function* () {
      const p = yield* project(EVENTS, { events: WANTED }, "");
      const { old } = yield* p.cmd(["rebuild", "create", "events"]);
      yield* p.addMigration("move", `RENAME TABLE ${old} TO archive`);
      const done = yield* p.apply;
      expect(done.trim().split("\n").at(-1)).toBe(
        "events has its new layout. Writes to it are safe again. The rebuild kept the old rows in archive.",
      );
      yield* p.cmd(["rebuild", "status", "events"], /old rows in archive\./);
      // Without its end, nobody knows whether the rename ran.
      yield* p.command(
        `ALTER TABLE ${p.journal} DELETE WHERE path LIKE '%_move/%' AND phase='succeeded' SETTINGS mutations_sync=1`,
      );
      yield* p.cmd(
        ["rebuild", "status", "events"],
        /a later statement .* has an unknown outcome/,
      );
    }),
  );
  // One apply can hold two rebuilds of a table.
  it.effect("says once that a table has its new layout", () =>
    Effect.gen(function* () {
      const p = yield* project(EVENTS, { events: WANTED }, "");
      const first = yield* p.cmd(["rebuild", "create", "events"]);
      yield* p.file("schema/events.sql", EVENTS + ";\n");
      const second = yield* p.cmd(["rebuild", "create", "events"]);
      const done = yield* p.apply;
      expect(done.match(/has its new layout/g)).toHaveLength(1);
      expect(done).toContain(
        `is done. The rebuild kept the old rows in ${first.old}.`,
      );
      expect(done).toContain(
        `safe again. The rebuild kept the old rows in ${second.old}.`,
      );
    }),
  );

  it.effect("refuses what the server would refuse later", () =>
    Effect.gen(function* () {
      const p = yield* project();
      const refused = (reason: RegExp, url = p.url) =>
        Effect.gen(function* () {
          const before = yield* p.fs.readDirectory(p.migrations);
          yield* run(
            [
              process.execPath,
              cli,
              "rebuild",
              "create",
              "events",
              p.migrations,
            ],
            url,
            reason,
            p.cwd,
          );
          expect(yield* p.fs.readDirectory(p.migrations)).toEqual(before);
        });
      yield* p.command("CREATE ROW POLICY hide ON events USING id > 3 TO ALL");
      yield* refused(/events: Row policy hide.* applies/);
      yield* p.command("DROP ROW POLICY hide ON events");
      const dependents = {
        "DICTIONARY d":
          "(id UInt64, name String) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'events')) LIFETIME(0) LAYOUT(FLAT())",
        "VIEW other": "AS SELECT id FROM events",
      };
      for (const [object, rest] of Object.entries(dependents)) {
        yield* p.command(`CREATE ${object} ${rest}`);
        yield* refused(/does not manage that object/);
        yield* p.command("DROP " + object);
      }
      yield* p.command("SYSTEM STOP MERGES events");
      const files = yield* p.fs.readDirectory(p.migrations);
      yield* p.cmd(["rebuild", "create", "events"]);
      const written = (yield* p.fs.readDirectory(p.migrations)).find(
        (f) => !files.includes(f),
      )!;
      yield* p.command(
        "ALTER TABLE events UPDATE name = 'x' WHERE id = 1 SETTINGS mutations_sync=0",
      );
      const id = yield* projectId(p.migrations);
      yield* p.command(journalDdl(p.backfills, "project"));
      yield* p.command(
        `INSERT INTO ${p.backfills} (project, path, digest, attempt, phase) VALUES ('${id}', 'one/v2/insert/0', 'd', 'a', 'started')`,
      );
      yield* p.fs.makeDirectory(join(p.dir, "backfills/one"), {
        recursive: true,
      });
      yield* p.file("backfills/one/backfill.json", "{}");
      // The same before anybody pauses writes for the copy.
      yield* p.cmd(
        ["migrate", "apply", "--json"],
        /Do not pause writes yet\. A mutation of events .* Backfill one has started .* After that, pause writes/,
      );
      yield* p.fs.remove(join(p.migrations, written), { recursive: true });
      yield* p.fs.remove(join(p.dir, "backfills"), { recursive: true });
      yield* p.command("DROP TABLE events_new");
      yield* p.command(
        `ALTER TABLE ${p.journal} DELETE WHERE path LIKE '${written}%' SETTINGS mutations_sync=1`,
      );
      yield* refused(/A mutation of events is still running/);
      yield* p.command("SYSTEM START MERGES events");
      yield* p.command(
        "ALTER TABLE events UPDATE name = 'x' WHERE id = 1 SETTINGS mutations_sync=1",
      );
      // A name that only the server knows.
      yield* p.command("CREATE TABLE events_new (id UInt8) ENGINE=Memory");
      yield* refused(/events_new/);
      yield* p.command("DROP TABLE events_new");
      expect(
        yield* p.cmd(["rebuild", "create", "events", "--preview"]),
      ).toMatchObject({
        target: expect.stringMatching(/not in this checkout: one\./),
      });
      yield* p.fs.makeDirectory(join(p.dir, "backfills/one"), {
        recursive: true,
      });
      yield* p.file("backfills/one/backfill.json", "{}");
      yield* refused(/Backfill one has started and is not verified/);
      yield* p.command("TRUNCATE TABLE " + p.backfills);
      const all = [
        `ALL ON ${p.database}.*`,
        "SELECT ON system.*",
        "SELECT ON clickbox.*",
      ];
      const reader = yield* role(p.url, all);
      yield* refused(/records the copy in .*_backfills\. Grant/, reader.url);
      yield* p.command(
        `GRANT INSERT, CREATE TABLE ON clickbox.* TO ${reader.name}`,
      );
      yield* p.command(
        `ALTER USER ${reader.name} SETTINGS insert_deduplicate = 1 CONST`,
      );
      const settings = /does not let this account use the settings/;
      yield* refused(settings, reader.url);
      yield* p.command(
        `ALTER USER ${reader.name} SETTINGS apply_deleted_mask = 1 CONST`,
      );
      yield* refused(settings, reader.url);
      yield* p.command(`ALTER USER ${reader.name} SETTINGS NONE`);
      yield* p.command(
        `REVOKE SELECT ON system.asynchronous_inserts FROM ${reader.name}`,
      );
      yield* refused(/Cannot check the running and queued/, reader.url);
      const user = yield* role(p.url, [
        `SELECT ON ${p.database}.*`,
        `SHOW ON ${p.database}.*`,
        `SHOW ROW POLICIES ON ${p.database}.*`,
        "SELECT ON system.*",
        "SELECT ON clickbox.*",
      ]);
      yield* refused(/more grants\. Grant SELECT, INSERT/, user.url);
      yield* p.command("ALTER TABLE events ADD COLUMN by_hand UInt8");
      yield* refused(/Managed schema drift/);
      yield* p.command("ALTER TABLE events DROP COLUMN by_hand");
      const create = yield* p.cmd(["rebuild", "create", "events", "--preview"]);
      expect(create).toMatchObject({
        path: null,
        target: expect.stringMatching(/holds 30 rows .* are free/),
      });
      const initial = (yield* p.fs.readDirectory(p.migrations)).find((f) =>
        f.endsWith("_initial"),
      );
      const applied = `migrations/${initial}/migration.sql`;
      yield* p.file(applied, EVENTS + " COMMENT 'edited';\n");
      yield* p.file("schema/events.sql", WANTED + " COMMENT 'edited';\n");
      yield* refused(/History differs/);
      yield* p.file(applied, EVENTS + ";\n");
      yield* p.file("schema/events.sql", WANTED + ";\n");
      yield* p.command(
        `ALTER TABLE ${p.journal} DELETE WHERE phase='succeeded' SETTINGS mutations_sync=1`,
      );
      yield* refused(/Unknown outcome for attempt/);
    }),
  );
  // The rows are older than the expression, so ClickHouse has never computed it
  // for them. The copy would, after writes are paused.
  const strings = "id UInt32, tenant String, day String";
  const plain = `CREATE TABLE events (${strings}) ENGINE=MergeTree ORDER BY id`;
  const BAD =
    "INSERT INTO events (id, tenant, day) VALUES (1, '7', '2026-01-01'), (2, 'guest', 'unknown')";
  it.effect.each<[string, string, string, RegExp]>([
    [
      "the partition key",
      "",
      `(${strings}) ENGINE=MergeTree PARTITION BY toYYYYMM(toDate(day)) ORDER BY id`,
      /PARTITION BY for every row.*toDate\(day\).*CANNOT_PARSE_DATE/,
    ],
    [
      "the sorting key",
      "",
      `(${strings}) ENGINE=MergeTree ORDER BY (toUInt64(tenant), id)`,
      /ORDER BY for every row.*CANNOT_PARSE_TEXT/,
    ],
    [
      "an index",
      "ADD INDEX x toUInt64(tenant) TYPE minmax GRANULARITY 1",
      `(${strings}, INDEX x toUInt64(tenant) TYPE minmax GRANULARITY 1) ENGINE=MergeTree ORDER BY (tenant, id)`,
      /INDEX x for every row.*CANNOT_PARSE_TEXT/,
    ],
    [
      "a default that older rows do not store",
      "ADD COLUMN n UInt64 DEFAULT tenant",
      `(${strings}, n UInt64 DEFAULT tenant) ENGINE=MergeTree ORDER BY (tenant, id)`,
      /cannot read every row of events.*CANNOT_PARSE_TEXT/,
    ],
    ...(
      [
        ["selects it", "SELECT id, toUInt64(tenant) ORDER BY id"],
        ["sorts by it", "SELECT id, tenant ORDER BY toUInt64(tenant)"],
        ["sums it", "SELECT day, sum(toUInt64(tenant)) GROUP BY day"],
        [
          "groups by it",
          "SELECT tenant, count() GROUP BY tenant, toUInt64(tenant)",
        ],
      ] as const
    ).map(([name, query]): [string, string, string, RegExp] => [
      "a projection that " + name,
      `ADD PROJECTION x (${query})`,
      `(${strings}, PROJECTION x (${query})) ENGINE=MergeTree ORDER BY (tenant, id)`,
      /PROJECTION x for every row.*CANNOT_PARSE_TEXT/,
    ]),
  ])(
    "finds rows before the pause that do not fit %s",
    ([, alter, to, reason]) =>
      Effect.gen(function* () {
        const p = yield* project(
          plain,
          { events: "CREATE TABLE events " + to },
          BAD,
        );
        if (alter) {
          yield* p.addMigration("more", "ALTER TABLE events " + alter);
          yield* p.apply;
        }
        const create = ["rebuild", "create", "events"];
        const error = yield* Effect.flip(p.cmd(create));
        expect(String(error)).toMatch(reason);
        // Nobody expects values of rows in a log.
        expect(String(error)).not.toMatch(/guest|unknown/);
        yield* p.command("TRUNCATE TABLE events");
        yield* p.command(
          BAD.replace("'guest', 'unknown'", "'8', '2026-01-02'"),
        );
        expect((yield* p.cmd([...create, "--preview"])).target).toContain(
          "holds 2 rows",
        );
      }),
  );
  it.effect("checks the rows after earlier migrations have changed them", () =>
    Effect.gen(function* () {
      const column = "n UInt64 DEFAULT tenant";
      const p = yield* project(
        plain,
        {
          events: `CREATE TABLE events (${strings}, ${column}) ENGINE=MergeTree ORDER BY (tenant, id)`,
        },
        BAD,
      );
      yield* p.addMigration("more", "ALTER TABLE events ADD COLUMN " + column);
      const later = /Earlier migrations still change events/;
      expect((yield* p.cmd(["rebuild", "create", "events"])).target).toMatch(
        later,
      );
      yield* p.cmd(
        ["migrate", "apply"],
        /Do not pause writes yet\. Earlier migrations still change events/,
      );
      yield* p.cmd(
        ["migrate", "apply"],
        /cannot read every row of events.*CANNOT_PARSE_TEXT/,
      );
    }),
  );
  it.effect("checks the rows in apply, and not in plan", () =>
    Effect.gen(function* () {
      const p = yield* project(
        plain,
        {
          events: `CREATE TABLE events (${strings}) ENGINE=MergeTree PARTITION BY toYYYYMM(toDate(day)) ORDER BY id`,
        },
        "INSERT INTO events VALUES (1, '7', '2026-01-01')",
      );
      yield* p.cmd(["rebuild", "create", "events"]);
      yield* p.command(BAD);
      expect(yield* p.text(["migrate", "plan"])).toMatch(
        /migrate apply first looks for rows that do not fit/,
      );
      yield* p.cmd(
        ["migrate", "apply"],
        /PARTITION BY for every row.*CANNOT_PARSE_DATE/,
      );
      // Nothing waits for a rebuild that cannot work.
      expect(
        yield* p.rows(
          "SELECT name FROM system.tables WHERE database=currentDatabase()",
        ),
      ).toEqual([{ name: "events" }]);
      yield* p.command("DELETE FROM events WHERE id = 2");
      yield* p.cmd(["migrate", "apply"], /1 statements applied/);
      yield* p.cmd(["rebuild", "run", "events", "--ingestion-paused"]);
      yield* p.apply;
      expect(yield* p.count("events")).toBe(2);
    }),
  );
  // Each batch and a single read stay below these limits. The last check of the
  // copy reads both tables at once and all partitions of the new one.
  it.effect(
    "finds limits before the pause that only the last check exceeds",
    () =>
      Effect.gen(function* () {
        const layout = (key: string) =>
          `CREATE TABLE events (id UInt64, day Date) ENGINE=MergeTree ${key}`;
        const p = yield* project(
          layout("ORDER BY id"),
          { events: layout("PARTITION BY toYYYYMM(day) ORDER BY id") },
          "INSERT INTO events SELECT number, toDate('2026-01-01') + number % 60 FROM numbers(1000000)",
        );
        for (const [setting, value, reason] of [
          [
            "max_rows_to_read",
            1_100_000,
            /did not finish: .*TOO_MANY_ROWS.*nothing wrong with the rows/,
          ],
          ...[
            "max_bytes_to_read",
            "max_bytes_to_read_leaf",
            "max_columns_to_read",
            "max_temporary_columns",
            "max_temporary_non_const_columns",
          ].map(
            (name) =>
              // Also one that is high enough.
              [
                name,
                1e12,
                new RegExp(`has the limit ${name} = 1000000000000\\.`),
              ] as const,
          ),
          ["max_partitions_to_read", 1, /The new table gets 3 partitions/],
          ["max_rows_to_group_by", 2, /3 partitions, .*max_rows_to_group_by/],
        ] as const) {
          const url = new URL(p.url);
          url.searchParams.set("clickhouse_setting_" + setting, String(value));
          yield* run(
            [
              process.execPath,
              cli,
              "rebuild",
              "create",
              "events",
              p.migrations,
            ],
            url.href,
            reason,
            p.cwd,
          );
        }
        yield* p.cmd(["rebuild", "create", "events", "--preview"]);
      }),
  );
  it.effect("computes and rebuilds a descending sorting key", () =>
    Effect.gen(function* () {
      const layout = (key: string) =>
        `CREATE TABLE events (id UInt64, code String) ENGINE=MergeTree ORDER BY ${key} SETTINGS allow_experimental_reverse_key=1`;
      const p = yield* project(
        layout("id"),
        { events: layout("(toUInt64(code) DESC, id)") },
        "INSERT INTO events VALUES (1, '7'), (2, 'guest'), (3, '9')",
      );
      yield* p.cmd(
        ["rebuild", "create", "events"],
        /cannot compute ORDER BY for every row of events/,
      );
      yield* p.command("DELETE FROM events WHERE code = 'guest'");
      yield* p.cmd(["rebuild", "create", "events"]);
      yield* p.cmd(["migrate", "apply"], /1 statements applied/);
      yield* p.cmd(["rebuild", "run", "events", "--ingestion-paused"]);
      yield* p.apply;
      expect(yield* p.rows("SELECT code FROM events")).toEqual([
        { code: "9" },
        { code: "7" },
      ]);
    }),
  );
  it.effect("refuses a byte limit of the account until the copy starts", () =>
    Effect.gen(function* () {
      const p = yield* project();
      const account = yield* role(p.url, [
        `ALL ON ${p.database}.*`,
        "SELECT ON system.*",
        "ALL ON clickbox.*",
      ]);
      const cmd = (args: string[], failure?: RegExp) =>
        run(
          [process.execPath, cli, ...args, p.migrations],
          account.url,
          failure,
          p.cwd,
        );
      const limit = (value: number) =>
        p.command(
          `ALTER USER ${account.name} SETTINGS max_bytes_to_read = ${value}`,
        );
      const refused =
        /This account has the limit max_bytes_to_read = 1000000000\. .*how many bytes/;
      const copy = ["rebuild", "run", "events", "--ingestion-paused"];
      yield* limit(1e9);
      yield* cmd(["rebuild", "create", "events"], refused);
      yield* limit(0);
      yield* cmd(["rebuild", "create", "events"]);
      yield* limit(1e9);
      yield* cmd(["migrate", "apply"], refused);
      yield* limit(0);
      yield* cmd(["migrate", "apply"], /1 statements applied/);
      yield* limit(1e9);
      yield* cmd(copy, refused);
      expect(yield* p.count("events_new")).toBe(0);
      yield* limit(0);
      yield* cmd([...copy, "--batches", "1"]);
      // Writes are paused now, so the copy goes on.
      yield* limit(1e9);
      yield* cmd(copy);
      expect(yield* p.count("events_new")).toBe(30);
    }),
  );
  it.effect.each<[string, number, string, string, number]>([
    // The last check of the copy has more than 800 elements.
    ["columns", 400, "ORDER BY id", "ORDER BY (c0, id)", 750],
    // The condition of a batch repeats the old key for each of its 25 parts.
    [
      "parts of the partition key",
      100,
      `PARTITION BY (${Array.from({ length: 25 }, (_, i) => "c" + i).join(", ")}) ORDER BY id`,
      "ORDER BY (c1, id)",
      1000,
    ],
  ])(
    "refuses a table with too many %s for a statement",
    ([, columns, from, to, limit]) =>
      Effect.gen(function* () {
        const layout = (keys: string) =>
          `CREATE TABLE events (id UInt32, ${Array.from({ length: columns }, (_, i) => `c${i} UInt32`).join(", ")}) ENGINE=MergeTree ${keys}`;
        const p = yield* project(
          layout(from),
          { events: layout(to) },
          "INSERT INTO events (id) VALUES (1)",
        );
        const create = ["rebuild", "create", "events"];
        const url = new URL(p.url);
        url.searchParams.set(
          "clickhouse_setting_max_ast_elements",
          String(limit),
        );
        yield* run(
          [process.execPath, cli, ...create, p.migrations],
          url.href,
          /refuses statements as large as those of the copy with TOO_BIG_AST/,
          p.cwd,
        );
        yield* p.cmd(create);
      }),
  );
  // The new table has partitions and the old one has none, so only reads of the
  // new one need more than the primary key.
  it.effect("rebuilds with settings that force an index", () =>
    Effect.gen(function* () {
      const layout = (key: string) =>
        `CREATE TABLE events (id UInt32, tenant UInt32, day Date) ENGINE=MergeTree ${key}`;
      const p = yield* project(layout("ORDER BY id"), {
        events: layout("PARTITION BY toYYYYMM(day) ORDER BY (tenant, id)"),
      });
      const url = new URL(p.url);
      for (const name of ["force_primary_key", "force_index_by_date"])
        url.searchParams.set("clickhouse_setting_" + name, "1");
      const cmd = (args: string[], failure?: RegExp) =>
        run(
          [process.execPath, cli, ...args, p.migrations, "--json"],
          url.href,
          failure,
          p.cwd,
        );
      yield* cmd(["rebuild", "create", "events"]);
      yield* cmd(["migrate", "apply"], /1 statements applied/);
      yield* cmd(["rebuild", "run", "events", "--ingestion-paused"]);
      const { confirmation } = JSON.parse(
        (yield* cmd(["migrate", "plan"]))!.stdout,
      );
      yield* cmd(["migrate", "apply", "--confirm", confirmation]);
      expect(yield* p.count("events")).toBe(30);
    }),
  );
  it.effect(
    "refuses rows that break a constraint, and a limit that the copy exceeds",
    () =>
      Effect.gen(function* () {
        const more = Array.from({ length: 40 }, (_, i) => `c${i} UInt8`).join(
          ", ",
        );
        const layout = (key: string) =>
          `CREATE TABLE events (id UInt32, tenant UInt32, day Date, \`my id\` UInt32, ${more}, CONSTRAINT small CHECK (\`my id\` < 100) AND (tenant != 9)) ENGINE=MergeTree ORDER BY ${key}`;
        const p = yield* project(layout("id"), {
          events: layout("(tenant, id)"),
        });
        const create = ["rebuild", "create", "events"];
        yield* p.cmd([...create, "--preview"]);
        // Only the copy reads this many columns.
        const url = new URL(p.url);
        url.searchParams.set("clickhouse_setting_max_columns_to_read", "30");
        yield* run(
          [process.execPath, cli, ...create, p.migrations],
          url.href,
          /This account has the limit max_columns_to_read = 30\. Clickbox cannot know/,
          p.cwd,
        );
        // The same definition again, which ClickHouse does not compare with the
        // rows that are there.
        for (const sql of [
          "ALTER TABLE events DROP CONSTRAINT small",
          "INSERT INTO events (id, `my id`) VALUES (500, 500)",
          "ALTER TABLE events ADD CONSTRAINT small CHECK (`my id` < 100) AND (tenant != 9)",
        ])
          yield* p.command(sql);
        yield* p.cmd(
          create,
          /break CONSTRAINT small.*SELECT \* FROM events WHERE/,
        );
        yield* p.command("DELETE FROM events WHERE id = 500");
        yield* p.cmd([...create, "--preview"]);
      }),
  );
  it.effect("checks a database that has no table yet", () =>
    Effect.gen(function* () {
      const p = yield* emptyProject;
      yield* p.addMigration("initial", EVENTS);
      yield* p.file("schema/events.sql", WANTED + ";\n");
      const create = ["rebuild", "create", "events"];
      yield* p.command("CREATE TABLE events_new (id UInt8) ENGINE=Memory");
      yield* p.exec(create, /events_new/);
      yield* p.command("DROP TABLE events_new");
      expect(yield* p.exec(create)).toMatchObject({
        target: expect.stringContaining("no table events yet"),
      });
    }),
  );
  it.effect("writes the migration without a server", () =>
    Effect.gen(function* () {
      const p = yield* project();
      const create = (url?: string) =>
        Effect.map(
          run(
            [
              process.execPath,
              cli,
              "rebuild",
              "create",
              "events",
              p.migrations,
            ],
            url,
            undefined,
            p.cwd,
          ),
          (r) => r!.stdout,
        );
      expect(yield* create()).toMatch(/no database was checked[^]*Created/);
      const written = (yield* p.fs.readDirectory(p.migrations)).at(-1)!;
      const away = join(p.dir, written);
      yield* Effect.promise(() => rename(join(p.migrations, written), away));
      expect(yield* create("http://127.0.0.1:9/x")).toMatch(
        /Could not check the database[^]*Created/,
      );
    }),
  );
});
