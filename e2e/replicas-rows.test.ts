import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { createClient } from "@clickhouse/client";
import { expect } from "vitest";
import { it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect } from "effect";
import { columns, untaggedColumns } from "../packages/cli/src/insights/log.ts";
import { sourceHash } from "../packages/mapper/src/source-hash.ts";
import { cli, run } from "./fixtures.ts";
import {
  columnsOf,
  compose,
  count,
  events,
  own,
  project,
  rows,
  send,
  servers,
  shared,
  startServers,
  waitFor,
  copySchema,
  jobFiles,
} from "./replicas.ts";

// What reads or writes rows on two servers: seeds, views, backfills and logs.
startServers();

it.live("lets a view read only rows that all servers have", () =>
  Effect.gen(function* () {
    const target = `CREATE TABLE totals (source String, n UInt64) ENGINE = ReplicatedSummingMergeTree ORDER BY source;
`;
    const view = (name: string, from: string, rest = "") =>
      `CREATE MATERIALIZED VIEW ${name} ${rest}TO totals AS SELECT '${name}' AS source, count() AS n FROM ${from};\n`;
    const { at, text, migration, apply, dir, fs } = yield* shared(
      "fed",
      target +
        events +
        view("of_theirs", "theirs") +
        view("of_each", "each") +
        view("of_events", "events"),
    );
    // Somebody else has a replicated table, and one with other rows on each server.
    for (const [name, engine] of [
      ["theirs", "ReplicatedMergeTree"],
      ["each", "MergeTree"],
    ])
      yield* send(
        0,
        `CREATE TABLE ${name} (id UInt64) ENGINE = ${engine} ORDER BY id`,
        "fed",
      );
    yield* at(1, "schema pull --external --table theirs --table each");
    expect(
      yield* fs.readFileString(join(dir, "external", "theirs.sql")),
    ).toContain("ENGINE = ReplicatedMergeTree ORDER BY id");
    expect(own((yield* text(0, "migrate plan")).stderr)).not.toContain(
      "Clickbox:",
    );
    expect((yield* at(0, "migrate apply")).applied).toHaveLength(5);
    expect((yield* at(1, "schema diff")).changes).toEqual([]);

    // Each server gets one row for each table.
    for (const server of [0, 1] as const)
      for (const name of ["theirs", "each", "events"])
        yield* send(
          server,
          `INSERT INTO ${name} (id) VALUES (${server})`,
          "fed",
        );
    for (const server of [0, 1] as const) {
      yield* send(server, "SYSTEM SYNC REPLICA fed.totals");
      expect(
        yield* rows(
          server,
          "SELECT source, toUInt32(sum(n)) AS n FROM fed.totals GROUP BY source ORDER BY source",
        ),
      ).toEqual([
        { source: "of_each", n: 2 },
        { source: "of_events", n: 2 },
        { source: "of_theirs", n: 2 },
      ]);
    }

    // Refuses the next migration, warns in the plan, and sends nothing.
    const next = "20261202000000_next";
    const history = yield* count(0, "shared.migrations");
    const refused = Effect.fnUntraced(function* (sql: string, reason: RegExp) {
      yield* migration(next, sql);
      const plan = yield* text(0, "migrate plan");
      expect(plan).toMatchObject({ exitCode: 0 });
      expect(plan.stderr).toContain("migrate apply would stop.");
      expect(plan.stderr).toMatch(reason);
      yield* at(0, "migrate apply", reason);
      expect(yield* count(0, "shared.migrations")).toBe(history);
      return plan.stderr;
    });
    const other = /reads the stored rows of each, which uses MergeTree/;
    yield* refused(
      view("hourly", "each", "REFRESH EVERY 1 HOUR APPEND "),
      other,
    );
    yield* refused(
      view("joined", "events INNER JOIN each ON events.id = each.id"),
      other,
    );

    // A replica outside the database gets rows that no view sees.
    yield* send(1, "CREATE DATABASE outside");
    const outsider = Effect.fnUntraced(function* (table: string) {
      const [found] = yield* rows<{ path: string }>(
        1,
        `SELECT zookeeper_path AS path FROM system.replicas WHERE database = 'fed' AND table = '${table}'`,
      );
      yield* send(
        1,
        `CREATE TABLE outside.${table} (id UInt64${table === "events" ? ", old String" : ""}) ENGINE = ReplicatedMergeTree('${found!.path}', 'outsider') ORDER BY id`,
      );
    });
    const leave = (table: string) =>
      send(1, `DROP TABLE outside.${table} SYNC`);
    for (const table of ["theirs", "events"]) {
      yield* outsider(table);
      // Changing a table first does not hide what it is.
      if (table === "events")
        yield* refused(
          "ALTER TABLE events ADD COLUMN extra UInt64;\n" +
            view("again", table),
          /View again reads events, which has 3 replicas/,
        );
      const warned = yield* refused(
        `CREATE TABLE early (id UInt64) ENGINE = ReplicatedMergeTree ORDER BY id;\n` +
          view("again", table),
        new RegExp(
          `View again reads ${table}, which has 3 replicas, but the database has 2`,
        ),
      );
      // The view that exists already misses rows too.
      expect(warned).toContain(`View of_${table} reads ${table}, which has 3`);
      yield* leave(table);
    }
    yield* send(1, "INSERT INTO fed.theirs VALUES (2)");
    yield* outsider("theirs");
    yield* send(1, "INSERT INTO outside.theirs VALUES (3)");
    yield* send(0, "SYSTEM SYNC REPLICA fed.theirs");
    expect(yield* count(0, "fed.theirs")).toBe(4);
    yield* send(0, "SYSTEM SYNC REPLICA fed.totals");
    expect(
      yield* rows(
        0,
        "SELECT toUInt32(sum(n)) AS n FROM fed.totals WHERE source = 'of_theirs'",
      ),
    ).toEqual([{ n: 3 }]);
    yield* leave("theirs");

    // One that joins during the run stops it right before the view.
    expect(
      yield* Effect.flip(apply(5000, { after: outsider("events") })),
    ).toMatchObject({
      reason: expect.stringMatching(/View again reads events, which has 3/),
    });
    // Only the first statement is in the history, so nothing is unfinished.
    expect(yield* count(0, "shared.migrations")).toBe(history + 2);
    const stopped = yield* at(0, "migrate status");
    expect(stopped.pending).toBe(1);
    expect(stopped.blocked).toBeFalsy();
    yield* leave("events");
    expect((yield* at(1, "migrate apply")).applied).toHaveLength(1);

    // Somebody gives a view another query by hand. The warning is about that one.
    yield* outsider("theirs");
    yield* send(
      0,
      "ALTER TABLE of_each MODIFY QUERY SELECT 'of_each' AS source, count() AS n FROM theirs",
      "fed",
    );
    const accept = yield* text(0, "schema accept --preserve-history --json");
    expect(accept.exitCode, accept.stdout).toBe(0);
    expect(accept.stderr).toContain("View of_each reads theirs, which has 3");
    yield* at(
      0,
      "schema accept --preserve-history --confirm " +
        JSON.parse(accept.stdout).confirmation,
    );
    expect((yield* at(1, "schema diff")).changes).toEqual([]);
    // Also without anything to accept.
    expect((yield* text(1, "schema accept")).stderr).toContain(
      "View of_each reads theirs, which has 3",
    );
    yield* leave("theirs");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("inserts rows and waits until every server has them", () =>
  Effect.gen(function* () {
    const { at, text, migration, apply } = yield* shared(
      "seeded",
      `CREATE TABLE events (id UInt64, a String) ENGINE = ReplicatedMergeTree ORDER BY id SETTINGS async_insert = 1;
CREATE TABLE copies (id UInt64) ENGINE = ReplicatedMergeTree ORDER BY id;
CREATE TABLE odd (id UInt64) ENGINE = ReplicatedMergeTree ORDER BY id SETTINGS min_replicated_logs_to_keep = 0, cleanup_delay_period = 1, cleanup_delay_period_random_add = 0, max_cleanup_delay_period = 1;
CREATE TABLE never (id UInt64) ENGINE = ReplicatedMergeTree ORDER BY id;
CREATE MATERIALIZED VIEW to_never TO never AS SELECT id FROM events WHERE id > 1000;
CREATE MATERIALIZED VIEW to_copies TO copies AS SELECT id FROM events;
CREATE MATERIALIZED VIEW to_odd TO odd AS SELECT id FROM copies WHERE id % 2 = 1;
`,
    );
    // Its settings would queue the rows and leave out those of a second seed.
    for (const server of [0, 1] as const) {
      yield* send(
        server,
        "CREATE USER seeder IDENTIFIED BY 'clickbox' SETTINGS async_insert = 1, wait_for_async_insert = 0, async_insert_busy_timeout_max_ms = 5000, async_insert_busy_timeout_min_ms = 5000, deduplicate_insert = 'enable', materialized_views_ignore_errors = 1, insert_quorum = 3",
      );
      for (const grant of [
        "ALL ON seeded.*",
        "CREATE TABLE, INSERT, SELECT, SHOW ON shared.*",
        "SELECT ON system.*",
      ])
        yield* send(server, `GRANT ${grant} TO seeder`);
    }
    const counts = Effect.fnUntraced(function* (server: 0 | 1) {
      const found = [];
      for (const table of ["events", "copies", "odd"])
        found.push(yield* count(server, "seeded." + table));
      return found;
    });
    const second = (action: "STOP" | "START", table: string) =>
      send(1, `SYSTEM ${action} FETCHES seeded.${table}`);
    const pending = Effect.fnUntraced(function* (n: number) {
      const status = yield* at(1, "migrate status");
      expect(status.pending).toBe(n);
      return status.attempt as string;
    });
    let day = 1;
    const next = (...sql: string[]) =>
      migration(
        `202701${String(++day).padStart(2, "0")}000000_next`,
        sql.map((s) => s + ";\n").join(""),
      );
    yield* at(0, "migrate apply");

    // Both seeds write the same rows.
    const seed = "INSERT INTO events VALUES (1, 'a'), (2, 'b')";
    yield* next(seed, seed);
    yield* at(0, "migrate apply", undefined, "seeder");
    for (const server of [0, 1] as const)
      expect(yield* counts(server)).toEqual([4, 4, 2]);
    yield* pending(0);
    const phases = yield* rows<{ phases: string[] }>(
      1,
      "SELECT arraySort(groupArray(phase)) AS phases FROM shared.migrations WHERE database_name = 'seeded' AND path LIKE '20270102000000_next%' GROUP BY attempt",
    );
    expect(phases).toEqual(
      Array(2).fill({ phases: ["confirmed", "started", "verified"] }),
    );

    // The second server cannot fetch what the second view wrote.
    yield* second("STOP", "odd");
    yield* next("INSERT INTO events VALUES (3, 'c')");
    expect(yield* Effect.flip(apply(1000))).toMatchObject({
      _tag: "ExecutionUncertain",
      reason: expect.stringMatching(
        /replica2 does not have all rows of odd yet/,
      ),
    });
    expect(yield* counts(0)).toEqual([5, 5, 3]);
    expect(yield* counts(1)).toEqual([5, 5, 2]);
    const slow = yield* pending(1);
    expect((yield* text(1, "migrate status")).stdout).toMatch(
      /Not finished: attempt .* ClickHouse accepted this INSERT/,
    );
    for (const server of [0, 1] as const)
      yield* send(server, "SYSTEM FLUSH LOGS");
    yield* at(0, "migrate apply", /replica2 does not have all rows of odd yet/);
    // The history shows that ClickHouse confirmed it, so any server can check.
    yield* at(
      1,
      "migrate resolve " + slow,
      /replica2 does not have all rows of odd yet/,
    );
    yield* second("START", "odd");
    yield* waitFor(at(0, "migrate apply"));
    yield* pending(0);

    // Without the row that every server confirms, nothing shows that a server is
    // up to date. So this stops before it looks at the replicas.
    for (const [i, noted] of (["never sent", "lost"] as const).entries()) {
      yield* next(`INSERT INTO events VALUES (${2 * i + 10}, 'n')`);
      expect(yield* Effect.flip(apply(1000, { noted }))).toMatchObject({
        _tag: "ExecutionUncertain",
        accepted: true,
        reason: expect.stringMatching(
          /^ClickHouse accepted this INSERT, but Clickbox could not confirm/,
        ),
      });
      const open = yield* pending(1);
      expect(
        yield* rows(
          0,
          `SELECT arraySort(groupArray(phase)) AS phases FROM shared.migrations WHERE attempt = '${open}'`,
        ),
      ).toEqual([
        { phases: noted === "lost" ? ["confirmed", "started"] : ["started"] },
      ]);
      yield* send(0, "SYSTEM FLUSH LOGS");
      yield* at(0, "migrate resolve " + open);
      yield* pending(0);
    }
    for (const server of [0, 1] as const)
      expect(yield* counts(server)).toEqual([7, 7, 3]);

    // Only the server that got it can prove it after a lost answer.
    yield* next("INSERT INTO events VALUES (5, 'd')");
    expect(yield* Effect.flip(apply(1000, "lost"))).toMatchObject({
      _tag: "ExecutionUncertain",
    });
    const lost = yield* pending(1);
    const recorded = Effect.map(
      rows<{ phases: string[] }>(
        0,
        `SELECT arraySort(groupArray(phase)) AS phases FROM shared.migrations WHERE attempt = '${lost}'`,
      ),
      ([row]) => row!.phases,
    );
    expect(yield* recorded).toEqual(["started", "unknown"]);
    for (const server of [0, 1] as const)
      yield* send(server, "SYSTEM FLUSH LOGS");
    yield* at(1, "migrate resolve " + lost, /Cannot prove INSERT outcome/);
    // The query log proves the insert, but the second server lacks rows of a view.
    yield* second("STOP", "odd");
    yield* send(0, "INSERT INTO seeded.odd VALUES (99)");
    // ClickHouse removes the entry from the log, although it is not fetched yet.
    yield* waitFor(
      Effect.flatMap(
        rows<{ n: string }>(
          0,
          "SELECT toString(count()) AS n FROM system.zookeeper WHERE path = (SELECT any(zookeeper_path) || '/log' FROM system.replicas WHERE database = 'seeded' AND table = 'odd')",
        ),
        ([log]) =>
          log?.n === "0"
            ? Effect.void
            : Effect.fail(new Error(`The log has ${log?.n} entries.`)),
      ),
    );
    yield* at(0, "migrate resolve " + lost, /replica2 does not have all rows/);
    expect(yield* recorded).toEqual(["confirmed", "started", "unknown"]);
    yield* second("START", "odd");
    yield* waitFor(at(1, "migrate resolve " + lost));
    expect(yield* recorded).toEqual([
      "confirmed",
      "started",
      "unknown",
      "verified",
    ]);
    yield* pending(0);
    for (const server of [0, 1] as const)
      expect(yield* counts(server)).toEqual([8, 8, 5]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("does not call a seed failed or done without a proof", () =>
  Effect.gen(function* () {
    for (const server of [0, 1] as const)
      yield* send(
        server,
        "CREATE USER careless IDENTIFIED BY 'clickbox' SETTINGS materialized_views_ignore_errors = 1",
      );
    for (const [name, answer] of [
      ["seedfails", "arrives"],
      ["seedunsent", "never sent"],
    ] as const) {
      const { at, migration, apply } = yield* shared(name, events);
      for (const server of [0, 1] as const)
        for (const grant of [
          `ALL ON ${name}.*`,
          "CREATE TABLE, INSERT, SELECT, SHOW ON shared.*",
          "SELECT ON system.*",
        ])
          yield* send(server, `GRANT ${grant} TO careless`);
      yield* at(0, "migrate apply");
      // One that Clickbox does not manage, and that fails after the table has the rows.
      if (name === "seedfails")
        yield* send(
          0,
          `CREATE MATERIALIZED VIEW default.fails ENGINE = Memory AS SELECT throwIf(id = 7) AS x FROM ${name}.events`,
        );
      yield* migration(
        "20270102000000_seed",
        "INSERT INTO events VALUES (7, 'a');\n",
      );
      expect(
        yield* Effect.flip(apply(1000, answer, undefined, "careless")),
      ).toMatchObject({
        _tag: "ExecutionUncertain",
      });
      for (const server of [0, 1] as const)
        yield* send(server, "SYSTEM FLUSH LOGS");
      const { attempt } = yield* at(1, "migrate status");
      for (const server of [0, 1] as const)
        for (const command of ["apply", "resolve " + attempt])
          yield* at(
            server,
            "migrate " + command,
            command === "apply" && answer !== "arrives"
              ? /./
              : /Cannot prove INSERT outcome/,
          );
      expect((yield* at(0, "migrate status")).pending).toBe(1);
      expect(
        yield* count(
          0,
          `system.query_log WHERE type = 'QueryStart' AND query_id = '${attempt}'`,
        ),
      ).toBe(answer === "arrives" ? 1 : 0);
      if (answer === "arrives") continue;
      // As the recovery guide says, once the request can no longer arrive.
      yield* Effect.tryPromise(async () => {
        const client = createClient({ url: servers[1], database: name });
        try {
          await client.command({
            query: "INSERT INTO events VALUES (7, 'a')",
            query_id: attempt,
            clickhouse_settings: {
              async_insert: 0,
              async_insert_max_data_size: 0,
              wait_for_async_insert: 1,
              deduplicate_insert: "disable",
            } as Record<string, string | number>,
          });
        } finally {
          await client.close();
        }
      });
      yield* send(1, "SYSTEM FLUSH LOGS");
      yield* at(0, "migrate resolve " + attempt, /Cannot prove INSERT outcome/);
      yield* at(1, "migrate resolve " + attempt);
      expect((yield* at(0, "migrate status")).pending).toBe(0);
    }
    yield* send(0, "DROP TABLE default.fails");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const phasesOf = (database: string, job: string) =>
  Effect.map(
    rows<{ row: string }>(
      0,
      `SELECT concat(path, ' ', phase) AS row FROM shared.migrations_backfills WHERE database_name = '${database}' AND startsWith(path, '${job}/') ORDER BY path, phase`,
    ),
    (found) => found.map((r) => r.row.slice(job.length + 1)),
  );
const insertsInto = Effect.fnUntraced(function* (
  database: string,
  table: string,
) {
  let n = 0;
  for (const server of [0, 1] as const) {
    yield* send(server, "SYSTEM FLUSH LOGS");
    n += yield* count(
      server,
      `system.query_log WHERE type = 'QueryStart' AND is_initial_query AND current_database = '${database}' AND startsWith(query, 'INSERT INTO ${table} ')`,
    );
  }
  return n;
});

it.live("copies batches only while every server has all rows", () =>
  Effect.gen(function* () {
    const found = yield* shared(
      "copied",
      copySchema +
        "CREATE TABLE sides (id UInt64) ENGINE = ReplicatedMergeTree ORDER BY id;\nCREATE TABLE odd (id UInt64) ENGINE = ReplicatedMergeTree ORDER BY id;\nCREATE MATERIALIZED VIEW to_odd TO odd AS SELECT copies.id AS id FROM copies INNER JOIN sides ON sides.id = copies.id % 2;\n",
    );
    const { at, job, migration } = found;
    yield* at(0, "migrate apply");
    yield* jobFiles(found, "copy");
    yield* jobFiles(found, "none");
    // It has not dropped the view yet, and the new one does not exist.
    yield* migration(
      "20270102000000_later",
      "DROP VIEW to_odd;\nCREATE TABLE later (id UInt64) ENGINE = ReplicatedMergeTree ORDER BY id;\nCREATE MATERIALIZED VIEW to_later TO later AS SELECT id FROM copies;\n",
    );
    const events = (from: number, n: number) =>
      send(
        0,
        `INSERT INTO copied.events SELECT number + ${from} FROM numbers(${n})`,
      );
    const second = (action: string) => send(1, "SYSTEM " + action);
    const stops = Effect.fnUntraced(function* (
      reason: RegExp,
      batches?: number,
    ) {
      const error = yield* Effect.flip(
        job(1, "resume", "copy", 1000, "arrives", batches),
      );
      expect(error).toMatchObject({
        reason: expect.stringMatching(reason),
      });
      expect(error).toMatchObject({
        reason: expect.stringMatching(
          /Then run clickbox backfill resume copy\. It goes on from there/,
        ),
      });
    });
    // It knows that these rows are dropped, but still has them.
    yield* events(0, 5);
    yield* send(1, "SYSTEM SYNC REPLICA copied.events");
    yield* second("STOP REPLICATION QUEUES copied.events");
    yield* send(0, "ALTER TABLE copied.events DROP PARTITION tuple()");
    yield* stops(/replica2 does not have all rows of events yet/);
    expect(yield* count(1, "copied.events")).toBe(5);
    yield* second("START REPLICATION QUEUES copied.events");
    // The same for repeated rows. A plain merge keeps all rows, so it can wait.
    for (let i = 0; i < 2; i++) yield* events(100, 2);
    yield* send(1, "SYSTEM SYNC REPLICA copied.events");
    yield* second("STOP REPLICATION QUEUES copied.events");
    yield* send(0, "OPTIMIZE TABLE copied.events FINAL");
    expect(yield* job(1, "run", "none", 1000, "arrives", 1)).toMatchObject({
      state: "paused",
      completed: 1,
    });
    yield* send(0, "OPTIMIZE TABLE copied.events FINAL DEDUPLICATE");
    yield* stops(/replica2 does not have all rows of events yet/);
    expect(yield* count(1, "copied.events")).toBe(4);
    yield* second("START REPLICATION QUEUES copied.events");
    yield* events(0, 15);

    // This server would copy 15 of 20 rows, and its own check would pass.
    yield* second("STOP FETCHES copied.events");
    yield* events(15, 5);
    yield* stops(
      /has not sent anything, because not every replica has the rows\. Replica replica2 does not have all rows of events yet/,
    );
    yield* second("START FETCHES copied.events");
    // It would also copy rows that the other server has already deleted.
    yield* second("STOP MERGES copied.events");
    yield* send(0, "ALTER TABLE copied.events DELETE WHERE id = 3");
    yield* stops(/Replica replica2 has not finished a mutation of events/);
    expect(yield* phasesOf("copied", "copy")).toEqual([]);
    yield* second("START MERGES copied.events");

    // The view would leave out rows for good, although the copy is complete.
    yield* second("STOP FETCHES copied.sides");
    yield* send(0, "INSERT INTO copied.sides VALUES (1)");
    yield* stops(/replica2 does not have all rows of sides yet/);
    expect(yield* phasesOf("copied", "copy")).toEqual([]);
    yield* second("START FETCHES copied.sides");

    // The batch is inserted, and only its check has to wait.
    for (const [i, table] of (["copies", "odd"] as const).entries()) {
      yield* send(0, `SYSTEM STOP FETCHES copied.${table}`);
      yield* stops(
        new RegExp(
          `Batch ${i} is inserted but not checked yet, because not every replica has the rows\\. Replica replica1 does not have all rows of ${table}`,
        ),
        1,
      );
      expect(yield* phasesOf("copied", "copy")).toEqual([
        ...Array.from({ length: i }, (_, n) => `v2/check/${n} verified`),
        ...Array.from({ length: i + 1 }, (_, n) => [
          `v2/insert/${n} started`,
          `v2/insert/${n} succeeded`,
        ]).flat(),
      ]);
      yield* send(0, `SYSTEM START FETCHES copied.${table}`);
    }

    // Rows that came during a pause. The rows of the last run do not cover them.
    yield* at(0, "backfill pause copy");
    yield* second("STOP FETCHES copied.events");
    yield* events(20, 20);
    yield* at(1, "backfill run copy --ingestion-paused", /Pause requested/);
    yield* stops(/replica2 does not have all rows of events yet/);
    yield* second("START FETCHES copied.events");
    expect(
      yield* at(0, "backfill resume copy --ingestion-paused"),
    ).toMatchObject({ state: "verified", completed: 4 });
    for (const server of [0, 1] as const) {
      expect(yield* at(server, "backfill status copy")).toMatchObject({
        state: "verified",
      });
      expect(yield* count(server, "copied.copies")).toBe(39);
      expect(yield* count(server, "copied.odd")).toBe(19);
    }
    // Four, and one of the job none.
    expect(yield* insertsInto("copied", "copies")).toBe(5);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("never sends a batch again without knowing what became of it", () =>
  Effect.gen(function* () {
    const found = yield* shared("unsure", copySchema);
    const { at, job } = found;
    yield* at(0, "migrate apply");
    yield* send(0, "INSERT INTO unsure.events SELECT number FROM numbers(40)");
    for (const [i, answer] of (
      [
        "lost",
        { noted: "lost", phase: "succeeded" },
        { noted: "never sent", phase: "succeeded" },
      ] as const
    ).entries()) {
      const name = "copy" + i;
      const table = "copies";
      yield* send(0, "TRUNCATE TABLE unsure.copies");
      yield* jobFiles(found, name);
      const before = yield* insertsInto("unsure", table);
      expect(
        yield* Effect.flip(job(0, "run", name, 1000, answer)),
      ).toMatchObject({
        reason: expect.stringMatching(/Unknown outcome for batch 0/),
      });
      const lost = i === 1;
      expect(yield* phasesOf("unsure", name)).toEqual([
        "v2/insert/0 started",
        ...(lost ? ["v2/insert/0 succeeded"] : []),
      ]);
      if (!lost) {
        for (const server of [0, 1] as const)
          for (const action of ["run", "resume"])
            yield* at(
              server,
              `backfill ${action} ${name} --ingestion-paused`,
              /[Uu]ncertain|outcome/,
            );
        expect(yield* insertsInto("unsure", table)).toBe(before + 1);
        // Only the server that got it can prove it.
        yield* at(1, `backfill resolve ${name}`, /Cannot prove INSERT outcome/);
        yield* at(0, `backfill resolve ${name}`);
      }
      expect(
        yield* at(1, `backfill resume ${name} --ingestion-paused`),
      ).toMatchObject({ state: "verified" });
      expect(yield* insertsInto("unsure", table)).toBe(before + 4);
      for (const server of [0, 1] as const)
        expect(yield* count(server, "unsure.copies")).toBe(40);
    }
    // Nobody sent it, and nothing can prove that.
    yield* send(0, "TRUNCATE TABLE unsure.copies");
    for (const [name, answer] of [
      ["unsent", "never sent"],
      ["unstarted", { noted: "lost", phase: "started" }],
    ] as const) {
      yield* jobFiles(found, name);
      yield* Effect.flip(job(0, "run", name, 1000, answer));
      expect(yield* phasesOf("unsure", name)).toEqual(["v2/insert/0 started"]);
      yield* send(0, "SYSTEM FLUSH LOGS");
      for (const action of ["run", "resume", "resolve"])
        yield* at(
          0,
          `backfill ${action} ${name} --ingestion-paused`.replace(
            /(resolve.*) --.*/,
            "$1",
          ),
          /./,
        );
      expect(yield* count(0, "unsure.copies")).toBe(0);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("copies with several workers and runs at once", () =>
  Effect.gen(function* () {
    const found = yield* shared("busy", copySchema);
    const { at, job, url, dir } = found;
    const migrations = join(dir, "migrations");
    yield* at(0, "migrate apply");
    yield* send(0, "INSERT INTO busy.events SELECT number FROM numbers(400)");
    yield* jobFiles(found, "many", { to: 400, concurrency: 4 });
    yield* send(1, "SYSTEM STOP FETCHES busy.copies");
    // Every worker stops at the same replica, and only once.
    const began = Date.now();
    yield* Effect.flip(job(0, "run", "many", 3000));
    expect(Date.now() - began).toBeLessThan(12_000);
    const open = (yield* phasesOf("busy", "many")).filter((p) =>
      p.endsWith("succeeded"),
    ).length;
    expect(open).toBeGreaterThan(0);
    expect(open).toBeLessThanOrEqual(4);
    yield* send(1, "SYSTEM START FETCHES busy.copies");
    // Two processes, each with its own server.
    const both = yield* Effect.all(
      ([0, 1] as const).map((server) =>
        Effect.result(
          run(
            [
              process.execPath,
              cli,
              ..."backfill run many --ingestion-paused".split(" "),
              migrations,
            ],
            url(server),
            undefined,
            dir,
          ),
        ),
      ),
      { concurrency: 2 },
    );
    for (const result of both)
      if (result._tag === "Failure")
        expect(String(result.failure)).toMatch(
          /Another run|Uncertain|no outcome|outcome of/i,
        );
    expect(
      yield* at(1, "backfill resume many --ingestion-paused"),
    ).toMatchObject({ state: "verified", completed: 40 });
    expect(yield* insertsInto("busy", "copies")).toBe(40);
    for (const server of [0, 1] as const)
      expect(yield* count(server, "busy.copies")).toBe(400);

    // One run writes a batch after another one has read the history. So the
    // other one only sees it in the row that all servers confirm.
    yield* send(0, "TRUNCATE TABLE busy.copies");
    yield* jobFiles(found, "raced");
    expect(
      yield* Effect.flip(
        job(0, "run", "raced", 60_000, {
          first: Effect.asVoid(
            at(1, "backfill run raced --ingestion-paused --batches 1"),
          ),
          phase: "started",
        }),
      ),
    ).toMatchObject({
      reason: expect.stringMatching(
        /Another run is or was working on this backfill\. This batch was not sent/,
      ),
    });
    expect(
      yield* at(0, "backfill resume raced --ingestion-paused"),
    ).toMatchObject({ state: "verified", completed: 4 });
    expect(yield* insertsInto("busy", "copies")).toBe(44);

    // A replica that comes during a run has not confirmed any row so far.
    yield* send(0, "TRUNCATE TABLE busy.copies");
    yield* jobFiles(found, "grown", { to: 400 });
    const error = yield* Effect.flip(
      job(0, "run", "grown", 60_000, {
        after: send(
          1,
          "CREATE DATABASE IF NOT EXISTS busier ENGINE = Replicated('/clickbox/busy', '1', 'third')",
        ),
      }),
    );
    expect(error).toMatchObject({
      reason: expect.stringMatching(/Unknown outcome for batch 0/),
    });
    yield* send(1, "DROP DATABASE busier SYNC");
    yield* send(0, "SYSTEM FLUSH LOGS");
    yield* at(0, "backfill resolve grown");
    yield* at(1, "backfill resume grown --ingestion-paused");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("refuses jobs whose rows depend on the server", () =>
  Effect.gen(function* () {
    const found = yield* shared(
      "choosy",
      copySchema.replace("(id UInt64)", "(id UInt64, at DateTime)"),
    );
    const { at } = found;
    yield* at(0, "migrate apply");
    yield* send(
      0,
      "INSERT INTO choosy.events SELECT number, now() FROM numbers(9)",
    );
    yield* send(
      0,
      "CREATE TABLE choosy.beside (id UInt64) ENGINE = MergeTree ORDER BY id",
    );
    for (const [name, files, reason] of [
      [
        "host",
        { verify: "hostName() != ''" },
        /verify\.sql uses function hostName/,
      ],
      [
        "lookup",
        { select: "dictGet('d', 'v', id)" },
        /backfill\.sql uses function dictGet/,
      ],
      [
        "member",
        { verify: "0 NOT IN beside" },
        /verify\.sql has beside after IN, which can be a table or a column/,
      ],
      [
        "plain",
        { verify: "(SELECT count() FROM beside) = 0" },
        /beside uses MergeTree, so only one server has the rows/,
      ],
    ] as const) {
      yield* jobFiles(found, name, files);
      yield* at(1, `backfill run ${name} --ingestion-paused`, reason);
      yield* at(1, `backfill status ${name}`);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("lets a migration wait until every server has a backfill", () =>
  Effect.gen(function* () {
    const found = yield* shared(
      "released",
      copySchema +
        "CREATE TABLE odd (id UInt64) ENGINE = ReplicatedMergeTree ORDER BY id;\nCREATE MATERIALIZED VIEW to_odd TO odd AS SELECT id FROM copies WHERE id % 2 = 1;\n",
    );
    const { at, job, apply, migration, fs, dir } = found;
    yield* at(0, "migrate apply");
    yield* jobFiles(found, "copy");
    yield* send(
      0,
      "INSERT INTO released.events SELECT number FROM numbers(40)",
    );
    // The view fills its table with the job, and is gone before the check.
    yield* migration(
      "20270102000000_later",
      "ALTER TABLE events ADD COLUMN extra String;\nDROP VIEW to_odd;\n",
    );
    yield* migration("20270103000000_after", "DROP TABLE events;\n");
    yield* fs.writeFileString(
      join(dir, "migrations", "20270103000000_after", "requires.json"),
      JSON.stringify({ backfill: "copy" }),
    );
    const stops = Effect.fnUntraced(function* (reason: RegExp) {
      const { token } = yield* at(0, "migrate plan");
      expect(yield* Effect.flip(apply(1000, "arrives", token))).toMatchObject({
        reason: expect.stringMatching(reason),
      });
      expect(yield* count(0, "released.events")).toBe(40);
      // No attempt is open.
      expect(yield* at(1, "migrate status")).toMatchObject({ pending: 1 });
      expect(yield* at(1, "migrate status")).not.toHaveProperty("blocked");
    });
    expect(yield* at(0, "backfill run copy --ingestion-paused")).toMatchObject({
      state: "verified",
    });
    yield* stops(
      /^2 statements applied\. Waiting for verified backfill\. Reverify with clickbox backfill reverify copy/,
    );

    // The last server to answer lacks rows, so its check would count too few.
    const fetches = (action: "STOP" | "START", table: string) =>
      send(1, `SYSTEM ${action} FETCHES released.${table}`);
    yield* fetches("STOP", "copies");
    yield* send(0, "INSERT INTO released.copies VALUES (1000)");
    const before = yield* phasesOf("released", "copy");
    expect(yield* Effect.flip(job(1, "reverify", "copy", 1000))).toMatchObject({
      reason: expect.stringMatching(
        /replica2 does not have all rows of copies yet.* Then run clickbox backfill reverify copy --ingestion-paused\. It inserts nothing\./,
      ),
    });
    expect(yield* phasesOf("released", "copy")).toEqual(before);
    yield* fetches("START", "copies");
    expect(
      yield* at(1, "backfill reverify copy --ingestion-paused"),
    ).toMatchObject({ state: "verified" });
    expect(yield* insertsInto("released", "copies")).toBe(4);

    // Verified, but a server that was away does not have everything.
    for (const table of ["copies", "odd"]) {
      yield* fetches("STOP", table);
      yield* send(0, `INSERT INTO released.${table} VALUES (1001)`);
      yield* stops(
        new RegExp(
          `^0 statements applied\\. Backfill copy is verified, but not every replica has the rows\\. Replica replica2 does not have all rows of ${table} yet.* Then run migrate apply again\\.$`,
        ),
      );
      yield* fetches("START", table);
    }
    const { token } = yield* at(1, "migrate plan");
    yield* at(1, "migrate apply --confirm " + token);
    for (const server of [0, 1] as const) {
      expect(yield* at(server, "migrate status")).toMatchObject({ pending: 0 });
      expect(yield* count(server, "released.copies")).toBe(42);
      expect(yield* count(server, "released.odd")).toBe(21);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("sends a seed only once its views can read all rows", () =>
  Effect.gen(function* () {
    const { at, apply, migration } = yield* shared(
      "joined",
      copySchema +
        "CREATE TABLE sides (id UInt64) ENGINE = ReplicatedMergeTree ORDER BY id;\nCREATE MATERIALIZED VIEW to_copies TO copies AS SELECT events.id AS id FROM events INNER JOIN sides ON sides.id = events.id;\n",
    );
    yield* at(0, "migrate apply");
    yield* migration(
      "20270102000000_seed",
      "INSERT INTO events VALUES (1), (2);\n",
    );
    // This server would write no rows through the view, without an error.
    yield* send(0, "SYSTEM STOP FETCHES joined.sides");
    yield* send(1, "INSERT INTO joined.sides VALUES (1), (2)");
    expect(yield* Effect.flip(apply(1000))).toMatchObject({
      _tag: "InvalidMigration",
      reason: expect.stringMatching(
        /^This INSERT was not sent, because not every replica has the rows\. Replica replica1 does not have all rows of sides yet.* Then run migrate apply again\.$/,
      ),
    });
    const status = yield* at(1, "migrate status");
    expect(status).toMatchObject({ pending: 1 });
    expect(status).not.toHaveProperty("blocked");
    expect(yield* insertsInto("joined", "events")).toBe(0);
    yield* send(0, "SYSTEM START FETCHES joined.sides");
    // Rows of this wait can be missing. They never stand for a statement.
    for (const phase of ["started", "failed"])
      for (const noted of ["never sent", "lost"] as const) {
        expect(yield* Effect.flip(apply(1000, { noted, phase }))).toMatchObject(
          {
            reason: expect.stringMatching(
              /^This INSERT was not sent, because Clickbox could not confirm a row of the history\./,
            ),
          },
        );
        const status = yield* at(1, "migrate status");
        expect(status).toMatchObject({ pending: 1 });
        expect(status).not.toHaveProperty("blocked");
        expect(status.statements.at(-1)).not.toHaveProperty("rejected");
      }
    expect(yield* insertsInto("joined", "events")).toBe(0);
    yield* at(0, "migrate apply");
    for (const server of [0, 1] as const)
      for (const table of ["events", "copies"])
        expect(yield* count(server, "joined." + table)).toBe(2);
    expect(yield* insertsInto("joined", "events")).toBe(1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("fills a view, and starts a new history of backfills", () =>
  Effect.gen(function* () {
    const found = yield* shared(
      "filled",
      "CREATE TABLE events (id UInt64, day Date, kind String, n UInt64) ENGINE = ReplicatedMergeTree ORDER BY id;\n",
    );
    const { at, migration, fs, dir } = found;
    // A history of its own, which somebody created without a replicated engine.
    yield* fs.writeFileString(
      join(dir, "clickbox.config.ts"),
      'export default { journal: "shared.filled" };\n',
    );
    yield* at(0, "migrate apply");
    const history = "shared.filled_backfills";
    yield* send(
      0,
      `CREATE TABLE ${history} (project UUID, database_name String DEFAULT currentDatabase(), path String, digest String, attempt String, phase String, recorded_at DateTime64(3) DEFAULT now64(3), checksum_version UInt8 DEFAULT 1, query_id String ALIAS attempt, duration_ms Nullable(UInt64), table_ids String) ENGINE = MergeTree ORDER BY (project, database_name, path, attempt)`,
    );
    yield* send(
      0,
      "INSERT INTO filled.events SELECT number, toDate('2026-01-01') + number % 6, if(number % 3 = 0, 'a', 'b'), 1 FROM numbers(60)",
    );
    yield* migration(
      "20270102000000_views",
      `CREATE TABLE totals (day Date, n UInt64) ENGINE = ReplicatedSummingMergeTree ORDER BY day;
CREATE MATERIALIZED VIEW to_totals TO totals AS SELECT day, sum(n) AS n FROM events WHERE kind = 'a' GROUP BY day;
CREATE TABLE counts (id UInt64, n UInt64) ENGINE = ReplicatedMergeTree ORDER BY id;
CREATE MATERIALIZED VIEW to_counts TO counts AS SELECT id, count() AS n FROM events GROUP BY id;
`,
    );
    yield* at(1, "migrate apply");
    yield* at(
      0,
      "backfill create totals --view to_totals --from 2026-01-01 --to 2026-01-07 --batch-size 2",
    );
    yield* at(
      0,
      "backfill create counts --view to_counts --from 0 --to 60 --batch-size 20 --concurrency 3",
    );
    const plain =
      /shared\.filled_backfills is not replicated, so each server has rows of its own\. .*RENAME TABLE shared\.filled_backfills TO shared\.filled_backfills_old/;
    for (const action of ["run", "resume", "pause"])
      yield* at(
        1,
        `backfill ${action} totals` +
          (action === "pause" ? "" : " --ingestion-paused"),
        plain,
      );
    yield* migration(
      "20270103000000_gated",
      "ALTER TABLE events ADD COLUMN extra String;\n",
    );
    yield* fs.writeFileString(
      join(dir, "migrations", "20270103000000_gated", "requires.json"),
      JSON.stringify({ backfill: "totals" }),
    );
    yield* at(1, "migrate apply", plain);
    const renew = Effect.gen(function* () {
      yield* send(0, `RENAME TABLE ${history} TO ${history}_old`);
      yield* send(
        0,
        `CREATE TABLE ${history} AS ${history}_old ENGINE = ReplicatedMergeTree ORDER BY (project, database_name, path, attempt)`,
      );
    });
    yield* renew;
    expect(
      yield* at(0, "backfill run totals --ingestion-paused --batches 1"),
    ).toMatchObject({ state: "paused", completed: 1 });
    expect(
      yield* at(1, "backfill resume totals --ingestion-paused"),
    ).toMatchObject({ state: "verified", completed: 3 });
    expect(
      yield* at(1, "backfill run counts --ingestion-paused"),
    ).toMatchObject({ state: "verified", completed: 3 });
    for (const server of [0, 1] as const) {
      expect(
        yield* rows(
          server,
          "SELECT toString(sum(n)) AS n FROM filled.totals UNION ALL SELECT toString(sum(n)) FROM filled.counts",
        ),
      ).toEqual(expect.arrayContaining([{ n: "20" }, { n: "60" }]));
    }
    // As the guide says, a verified job can move to another history.
    yield* send(0, `DROP TABLE ${history}_old SYNC`);
    yield* renew;
    yield* at(
      0,
      "backfill run totals --ingestion-paused",
      /Use an empty isolated destination/,
    );
    // A migration does not know either that the job was verified.
    yield* at(
      1,
      "migrate apply",
      /0 statements applied\. Waiting for verified backfill\. Run clickbox backfill plan totals/,
    );
    yield* send(
      0,
      `INSERT INTO ${history} SELECT * FROM ${history}_old WHERE database_name = 'filled' AND startsWith(path, 'totals/')`,
    );
    for (const server of [0, 1] as const)
      expect(yield* at(server, "backfill status totals")).toMatchObject({
        state: "verified",
      });
    yield* at(1, "migrate apply");
    expect(yield* columnsOf(0, "filled.events")).toBe("id,day,kind,n,extra");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// Last, because it stops a server and that server then starts empty.
it.effect("reads the query logs of a cluster", () =>
  Effect.gen(function* () {
    const { dir, fs } = yield* project;
    const sql = "SELECT 1 AS one\n";
    yield* fs.makeDirectory(join(dir, "queries"));
    yield* fs.writeFileString(join(dir, "queries", "one.sql"), sql);
    // Runs in the database logged, some hours ago.
    const log = (server: 0 | 1, hours: number, runs: number, ms: number) =>
      send(
        server,
        `INSERT INTO system.query_log (type, event_date, event_time,
            query_duration_ms, query_id, current_database, is_initial_query)
          SELECT 'QueryFinish', toDate(event_time), now() - INTERVAL ${hours} HOUR AS event_time,
            ${ms}, 'clickbox-${sourceHash(sql)}-' || toString(generateUUIDv4(number)),
            'logged', 1 FROM numbers(${runs})`,
      );
    const grant = `SELECT(${columns.join(", ")}) ON system.query_log`;
    yield* send(0, "CREATE DATABASE logged");
    for (const server of [0, 1] as const) {
      yield* send(server, "CREATE USER insights IDENTIFIED BY 'clickbox'");
      yield* send(server, `GRANT ${grant} TO insights`);
      yield* send(server, "SYSTEM FLUSH LOGS query_log");
      yield* log(server, 24 * 40, 1, 1);
      yield* log(server, 24 * 10, 30, 100);
    }
    yield* log(0, 24, 30, 100);
    yield* log(1, 24, 30, 200);
    const url = servers[0]!.replace("default", "insights") + "/logged";
    const read = (cluster?: string, ...args: string[]) =>
      Effect.sync(() => {
        const { status, stdout, stderr } = spawnSync(
          process.execPath,
          [
            cli,
            "insights",
            ...(cluster ? ["--cluster", cluster] : []),
            ...args,
          ],
          {
            cwd: dir,
            encoding: "utf8",
            env: { ...process.env, CLICKBOX_URL: url },
          },
        );
        return { exitCode: status, stdout, stderr };
      });
    const failure = Effect.fnUntraced(function* (cluster: string) {
      const { exitCode, stdout, stderr } = yield* read(cluster);
      expect(exitCode, stdout).toBe(2);
      return stderr;
    });
    const json = Effect.fnUntraced(function* (cluster?: string) {
      const { exitCode, stdout, stderr } = yield* read(cluster, "--json");
      expect(exitCode, stdout + stderr).toBe(0);
      return JSON.parse(stdout);
    });

    // Without a cluster, today's grants are enough.
    expect(yield* json()).toMatchObject({
      cluster: null,
      complete: true,
      servers: [{ name: "replica1" }],
      queries: [{ runs: 30, totalMs: 3000 }],
    });
    expect(yield* failure("pair")).toContain("GRANT READ ON REMOTE TO");
    yield* send(0, "GRANT READ ON REMOTE TO insights");
    for (const cluster of ["pair", "twice"]) {
      const found = yield* json(cluster);
      expect(found).toMatchObject({
        cluster,
        complete: true,
        compared: true,
        limits: { time: true, memory: true, threads: true },
        servers: [{ name: "replica1" }, { name: "replica2" }],
        queries: [
          {
            files: ["queries/one.sql"],
            runs: 60,
            totalMs: 9000,
            previous: { runs: 60, totalMs: 6000 },
            versions: [{ p95Ms: 200, servers: 2 }],
          },
        ],
      });
      expect(found.queries[0].change).toBeCloseTo(0.5);
    }
    const text = (yield* read("pair")).stdout;
    expect(text).toMatch(/^queries\/one\.sql +60 .* ≤ 200 ms .* \+50%$/m);
    expect(text).toContain("Read from 2 servers of cluster pair: replica1 (");

    // The same untagged query on both servers.
    for (const server of [0, 1] as const) {
      yield* send(
        server,
        `INSERT INTO system.query_log (type, event_date, event_time,
            query_duration_ms, query_id, current_database, is_initial_query,
            query_kind, tables, normalized_query_hash)
          SELECT 'QueryFinish', toDate(event_time), now() - INTERVAL 5 HOUR AS event_time,
            ${100 + server}, toString(generateUUIDv4(number)), 'logged', 1,
            'Select', ['logged.t${server}'], 18446744073709551615 FROM numbers(30)`,
      );
      // One that moved from the second server to the first.
      yield* send(
        server,
        `INSERT INTO system.query_log (type, event_date, event_time,
            query_duration_ms, query_id, current_database, is_initial_query,
            query_kind, tables, normalized_query_hash)
          SELECT 'QueryFinish', toDate(event_time), now() - INTERVAL ${server ? 240 : 5} HOUR AS event_time,
            100, toString(generateUUIDv4(number)), 'logged', 1,
            'Select', [], 42 FROM numbers(30)`,
      );
      if (server === 0)
        yield* send(
          0,
          `GRANT SELECT(${untaggedColumns.join(", ")}) ON system.query_log TO insights`,
        );
    }
    // Only the second server lacks a grant.
    const lacking = yield* read("pair", "--untagged");
    expect(lacking.stderr).toContain(
      `run on every server\n  GRANT SELECT(${untaggedColumns.join(", ")}) ON`,
    );
    expect(lacking.stderr).not.toContain("READ ON REMOTE");
    yield* send(
      1,
      `GRANT SELECT(${untaggedColumns.join(", ")}) ON system.query_log TO insights`,
    );
    // All columns, but not the other server.
    yield* send(0, "REVOKE READ ON REMOTE FROM insights");
    const alone = yield* read("pair", "--untagged");
    expect(alone.stderr).toContain(
      "cannot read other servers. Ask an administrator to run on every server\n  GRANT READ ON REMOTE TO <account>\n",
    );
    yield* send(0, "GRANT READ ON REMOTE TO insights");
    const listed = yield* read("pair", "--untagged", "--json");
    expect(listed.exitCode, listed.stdout).toBe(0);
    expect(JSON.parse(listed.stdout).untagged.queries).toContainEqual(
      expect.objectContaining({
        hash: "42",
        runs: 30,
        previous: expect.objectContaining({ runs: 30, totalMs: 3000 }),
        change: 0,
      }),
    );
    expect(JSON.parse(listed.stdout).untagged.queries).toContainEqual(
      expect.objectContaining({
        hash: "18446744073709551615",
        kind: "Select",
        tables: ["logged.t0", "logged.t1"],
        runs: 60,
        totalMs: 6030,
        p95Ms: 101,
        servers: 2,
      }),
    );

    // What a server on its own reports about its log.
    yield* send(
      1,
      "ALTER USER insights SETTINGS log_queries_min_query_duration_ms = 50",
    );
    const filtered = yield* json("pair");
    expect(filtered).toMatchObject({ compared: false, complete: true });
    expect(filtered.notes.join("\n")).toContain("at least 50 ms");
    yield* send(1, "ALTER USER insights SETTINGS NONE");

    // The second server samples, and only that one.
    yield* send(
      1,
      "ALTER USER insights SETTINGS log_queries_probability = 0.5",
    );
    for (let i = 0; i < 3; i++) {
      const { compared, notes } = yield* json("pair");
      expect(compared).toBe(false);
      expect(notes[0]).toContain(
        "A server of this cluster may log only a sample",
      );
    }
    yield* send(1, "ALTER USER insights SETTINGS NONE");

    // Settings on the first server do not hide those of the second one.
    const shown = Effect.fnUntraced(function* (one: string, two: string) {
      yield* send(0, "ALTER USER insights SETTINGS " + one);
      yield* send(1, "ALTER USER insights SETTINGS " + two);
      const found = yield* json("pair");
      yield* send(0, "ALTER USER insights SETTINGS NONE");
      yield* send(1, "ALTER USER insights SETTINGS NONE");
      expect(found.queries[0].runs).toBe(60);
      return {
        compared: found.compared,
        limits: found.limits.time,
        notes: found.notes.join("\n"),
      };
    });
    const sample = "may log only a sample";
    const hidden = "hide those on the other servers";
    const explicit =
      "log_queries = 1, log_queries_min_query_duration_ms = 0, log_queries_min_type = 'QUERY_START'";
    for (const [one, two, note] of [
      ["log_queries_probability = 1", "log_queries_probability = 0.5", sample],
      [
        "log_queries_probability = 1, readonly = 1",
        "log_queries_probability = 0.5",
        sample,
      ],
      [explicit, "log_queries_min_query_duration_ms = 50", "at least 50 ms"],
      [explicit, "log_queries = 0", "logging is off"],
      [
        explicit,
        "log_queries_min_type = 'EXCEPTION_WHILE_PROCESSING'",
        "failed queries",
      ],
      // Those of the first server still count for itself.
      ["log_queries_probability = 0.5", "NONE", sample],
      ["log_queries = 0", "NONE", "logging is off"],
      ["log_queries_min_query_duration_ms = 50", "NONE", "at least 50 ms"],
    ] as const) {
      const result = yield* shown(one, two);
      expect(result, one).toMatchObject({
        compared: false,
        limits: !one.includes("readonly"),
      });
      expect(result.notes, one).toContain(note);
      expect(result.notes, one).not.toContain(hidden);
    }
    expect(yield* shown(explicit, explicit)).toMatchObject({
      compared: true,
      limits: true,
    });
    // This account cannot reset its setting, except on ClickHouse 26.4, which
    // accepts DEFAULT for it. Then nothing is hidden.
    const constant = "log_queries_min_type = 'QUERY_FINISH' CONST";
    yield* send(0, "ALTER USER insights SETTINGS " + constant);
    const resets = yield* Effect.promise(async () => {
      const client = createClient({ url });
      try {
        await client.command({
          query: "SELECT 1 SETTINGS log_queries_min_type = DEFAULT",
        });
        return true;
      } catch (error) {
        expect(error).toMatchObject({ code: "452" });
        return false;
      } finally {
        await client.close();
      }
    });
    const fixed = yield* shown(
      constant,
      "log_queries_min_type = 'EXCEPTION_WHILE_PROCESSING'",
    );
    expect(fixed).toMatchObject({ compared: false, limits: true });
    if (resets) {
      expect(fixed.notes).toContain("failed queries");
      expect(fixed.notes).not.toContain(hidden);
    } else expect(fixed.notes).toContain(hidden);

    const [year, month] = (yield* json()).servers[0].version
      .split(".")
      .map(Number);
    const oldAnalyzer = year === 26 && month < 9;
    // Accounts that get one row, or part of a result, still get every server.
    for (const settings of [
      "limit = 1",
      "limit = 1, distributed_group_by_no_merge = 1",
      "distributed_group_by_no_merge = 2",
      "max_result_rows = 1, result_overflow_mode = 'break', max_block_size = 1",
      "aggregate_functions_null_for_empty = 1, readonly = 1",
      "empty_result_for_aggregation_by_empty_set = 1, readonly = 1",
      // Each value is joined as one row, which these must not leave out.
      "join_algorithm = 'hash', max_bytes_in_join = 1, join_overflow_mode = 'break'",
      "join_algorithm = 'hash', max_rows_in_join = 1, join_overflow_mode = 'break'",
      // ClickHouse 26.9 and later refuse this.
      ...(oldAnalyzer ? ["enable_analyzer = 0"] : []),
    ]) {
      yield* send(0, "ALTER USER insights SETTINGS " + settings);
      expect(yield* json("pair"), settings).toMatchObject({
        compared: true,
        servers: [{ name: "replica1" }, { name: "replica2" }],
        queries: [
          { runs: 60, totalMs: 9000, previous: { runs: 60, totalMs: 6000 } },
        ],
      });
    }
    yield* send(0, "ALTER USER insights SETTINGS NONE");

    // An error is not a server that is missing.
    expect(yield* failure("nowhere")).toContain("has no cluster nowhere");
    expect(yield* failure("no_secret")).toContain(
      "refused the connection from another",
    );
    yield* send(
      1,
      "REVOKE SELECT(read_rows) ON system.query_log FROM insights",
    );
    expect(yield* failure("pair")).toContain("on every server");
    yield* send(1, `GRANT ${grant} TO insights`);
    // A limit that only the second server reaches.
    yield* send(1, "ALTER USER insights SETTINGS max_bytes_to_read = 1");
    expect(yield* failure("pair")).toContain("than allowed");
    yield* send(1, "ALTER USER insights SETTINGS NONE");

    // This server has only existed for a few days.
    yield* send(
      1,
      "ALTER TABLE system.query_log DELETE WHERE event_time < now() - INTERVAL 5 DAY SETTINGS mutations_sync = 2",
    );
    const shorter = yield* json("pair");
    expect(shorter).toMatchObject({
      compared: false,
      complete: true,
      queries: [{ runs: 60, previous: null, newVersionSince: null }],
    });
    // The first server has runs of ten days ago.
    const start =
      /because the shortest log of these servers starts at (\S+) (\S+) UTC/.exec(
        shorter.notes.join("\n"),
      )!;
    expect(Date.parse(`${start[1]}T${start[2]}Z`)).toBeGreaterThan(
      Date.now() - 2 * 86_400_000,
    );

    yield* Effect.tryPromise(() =>
      compose("stop", "--timeout", "1", "replica2"),
    );
    const partial = yield* json("pair");
    expect(partial).toMatchObject({
      complete: false,
      compared: false,
      servers: [{ name: "replica1" }],
      queries: [{ runs: 30, previous: null, change: null }],
    });
    expect(partial.notes[0]).toContain(
      "At least one server of cluster pair did not answer.",
    );
    // Its own settings would leave out a server without a word.
    yield* send(0, "ALTER USER insights SETTINGS skip_unavailable_shards = 1");
    expect((yield* json("pair")).notes[0]).toContain("did not answer.");
    // This account cannot leave out a server.
    yield* send(0, "ALTER USER insights SETTINGS readonly = 1");
    expect(yield* failure("pair")).toContain("may not leave it out");
    yield* send(
      0,
      "ALTER USER insights SETTINGS readonly = 1, skip_unavailable_shards = 1",
    );
    const silent = yield* json("pair");
    expect(silent).toMatchObject({ complete: false, compared: false });
    expect(silent.notes[0]).toContain("leave out servers of the cluster");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
