import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { clickboxJson } from "./fixtures.ts";
import { proxy, type Rule } from "./proxy.ts";
import { connect, fixture, role } from "./server.ts";

// A copy that is wrong, or that writes after the swap, loses or repeats rows. So
// every case compares both tables, and how often each insert was sent.
export const COPY = /^\s*INSERT INTO events_new /;
export const ASIDE = /^RENAME TABLE events_new TO events_new_drop_/;
export const DROP = /^DROP TABLE events_new/;
export const CREATE = /^\s*CREATE TABLE events_new/;
export const CLOSED = /"path":"rebuild:[^"]*\/closed"/;
export const paused = ["--ingestion-paused"];
export const rebuildSql = (
  definition = "(id UInt32, day Date, v String) ENGINE=MergeTree PARTITION BY day ORDER BY (v, id)",
  columns = "id, day, v",
  computed = "",
) =>
  [
    "CREATE TABLE events_new " + definition,
    `INSERT INTO events_new (${columns}) ${computed}SELECT ${columns} FROM events`,
    "EXCHANGE TABLES events AND events_new",
    "RENAME TABLE events_new TO events_old_1",
  ].join(";\n");
// events holds four rows in two partitions.
export const project = Effect.fn("Rebuild.project")(function* (
  options: {
    table?: string;
    rows?: string;
    before?: string;
    sql?: string;
  } = {},
) {
  const p = yield* fixture;
  yield* p.addMigration(
    "days",
    "DROP TABLE events;\n" +
      (options.table ??
        "CREATE TABLE events (id UInt32, day Date, v String) ENGINE=MergeTree PARTITION BY day ORDER BY id"),
  );
  const at =
    (url: string) =>
    (args: string[], failure?: RegExp): Effect.Effect<any> =>
      clickboxJson([...args, p.migrations], url, failure, p.cwd) as any;
  const cmd = at(p.url);
  const apply = (url = p.url, failure?: RegExp) =>
    Effect.gen(function* () {
      const { confirmation } = yield* cmd(["migrate", "plan"]);
      return yield* at(url)(
        [
          "migrate",
          "apply",
          ...(confirmation ? ["--confirm", confirmation] : []),
        ],
        failure,
      );
    });
  yield* apply();
  if (options.rows !== "")
    yield* p.command(
      options.rows ??
        "INSERT INTO events SELECT number, toDate('2026-01-01') + number % 2, toString(number) FROM numbers(4)",
    );
  if (options.before) {
    yield* p.addMigration("before", options.before);
    yield* apply();
  }
  const rebuilds = yield* p.addMigration(
    "rebuild",
    options.sql ?? rebuildSql(),
  );
  const count = (table: string) =>
    Effect.map(
      p.rows(`SELECT toUInt32(count()) AS n FROM ${table}`),
      (rows) => (rows as { n: number }[])[0]!.n,
    );
  const uuid = (table: string) =>
    Effect.map(
      p.rows(
        `SELECT toString(uuid) AS u FROM system.tables WHERE database=currentDatabase() AND name='${table}'`,
      ),
      (rows) => (rows as { u: string }[])[0]?.u,
    );
  const rebuild = (
    action: string,
    args: string[] = [],
    failure?: RegExp,
    url = p.url,
  ) => at(url)(["rebuild", action, "events", ...args], failure);
  return {
    ...p,
    rebuilds,
    at,
    cmd,
    apply,
    count,
    uuid,
    rebuild,
    // The user says that a restart without an end is not running any more.
    settle: Effect.gen(function* () {
      const { confirmation } = yield* rebuild("resolve");
      yield* rebuild("resolve", ["--confirm", confirmation]);
    }),
    // Give up the copy, with the approval that the first call asks for.
    restart: (url = p.url, failure?: RegExp) =>
      Effect.gen(function* () {
        const { confirmation } = yield* rebuild("restart");
        return yield* rebuild(
          "restart",
          ["--confirm", confirmation],
          failure,
          url,
        );
      }),
    // The rest of a rebuild. No row may be lost or there twice.
    finish: (rows = 4) =>
      Effect.gen(function* () {
        yield* rebuild("run", paused);
        yield* apply();
        expect(yield* count("events")).toBe(rows);
        expect(yield* count("events_old_1")).toBe(rows);
        expect(
          yield* p.rows(
            "SELECT * FROM events EXCEPT SELECT * FROM events_old_1",
          ),
        ).toEqual([]);
        expect(yield* cmd(["migrate", "status"])).toMatchObject({ pending: 0 });
        expect(yield* cmd(["schema", "diff"])).toMatchObject({ changes: [] });
      }),
    jobs: Effect.map(
      p.rows(
        `SELECT path, phase FROM ${p.backfills} WHERE database_name=currentDatabase() ORDER BY path, phase`,
      ),
      (rows) => rows as { path: string; phase: string }[],
    ),
  };
});
export const waiting =
  /holds 4 rows .*rebuild run events --ingestion-paused.*Keep writes to events paused/s;
// apply creates the new table and stops at the copy.
export const created = (options?: Parameters<typeof project>[0]) =>
  Effect.tap(project(options), (p) =>
    Effect.gen(function* () {
      yield* p.cmd(["migrate", "apply"], /1 statements applied/);
    }),
  );
// A deploying user whose settings can hide something without an error.
export const userWith = (
  p: { url: string; database: string },
  settings: string,
) =>
  Effect.gen(function* () {
    const user = yield* role(p.url, [
      `ALL ON ${p.database}.*`,
      "SELECT, INSERT, CREATE TABLE, CREATE DATABASE ON clickbox.*",
      "SELECT ON system.*",
    ]);
    const admin = yield* connect(p.url);
    yield* Effect.promise(() =>
      admin.command({ query: `ALTER USER ${user.name} SETTINGS ${settings}` }),
    );
    return user.url;
  });
// Hides the parts of events_old_1.
export const hidesOld =
  "additional_table_filters = '{\\'system.parts\\':\\'length(table) != 12\\'}'";
export const faulty = (url: string, ...rules: Rule[]) => proxy(url, { rules });
// Runs each of these right before the first request that matches it, in this order.
export const before = <R>(
  url: string,
  ...events: (readonly [RegExp, Effect.Effect<unknown, unknown, R>])[]
) =>
  Effect.gen(function* () {
    const context = yield* Effect.context<R>();
    let next = 0;
    return yield* faulty(
      url,
      ...events.map(([match, run], i) => ({
        match: ({ sql }: { sql: string }) =>
          next === i && match.test(sql) && !!++next,
        fault: {
          holdRequest: () => Effect.runPromiseWith(context)(Effect.orDie(run)),
        },
      })),
    );
  });
// What the published version 0.9.0 sent for the first batch of `project`, and
// the first part of the digest that it recorded. Do not generate these again.
export const OLD_COPY =
  "INSERT INTO events_new (`id`, `day`, `v`) SELECT `id`, `day`, `v` FROM events WHERE _partition_id = '20260101' SETTINGS insert_allow_materialized_columns = 1, max_partitions_per_insert_block = 0, insert_deduplicate = 0, use_skip_indexes = 0";
export const OLD_HASH = "650b82c68d23fe7d";
export const OLD_DIGEST =
  "874a42e413d99cce80ed0ff7876608eff8a2e2742c5ebd0ac1f9a1667297d7fa";
// Turns the journal of a copy with one insert into the one that 0.9.0 wrote, and
// returns the ID of that insert.
export const asOldVersion = Effect.fn("Rebuild.asOldVersion")(function* (
  p: Effect.Success<ReturnType<typeof project>>,
) {
  const inserts = `path LIKE '%/v2/insert/%' AND NOT endsWith(attempt, ':${OLD_HASH}')`;
  yield* p.command(
    `INSERT INTO ${p.backfills} SELECT * REPLACE (concat(splitByChar(':', attempt)[1], ':${OLD_HASH}') AS attempt) FROM (SELECT * FROM ${p.backfills} WHERE ${inserts})`,
  );
  yield* p.command(
    `ALTER TABLE ${p.backfills} DELETE WHERE ${inserts}, UPDATE digest = concat('${OLD_DIGEST}', substring(digest, 65)) WHERE 1 SETTINGS mutations_sync = 1`,
  );
  const rows = (yield* p.rows(
    `SELECT DISTINCT attempt FROM ${p.backfills} WHERE path LIKE '%/v2/insert/0'`,
  )) as { attempt: string }[];
  expect(rows).toEqual([
    { attempt: expect.stringMatching(new RegExp(`^[^:]+:${OLD_HASH}$`)) },
  ]);
  return rows[0]!.attempt;
});
