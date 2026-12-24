import type { ClickHouseSettings } from "@clickhouse/client";
import { expect } from "@effect/vitest";
import { Effect, Schedule } from "effect";
import { hold, start } from "./hold.ts";
import {
  ASIDE,
  CLOSED,
  COPY,
  DROP,
  asOldVersion,
  created,
  faulty,
  paused,
} from "./rebuild-project.ts";
import { proxy } from "./proxy.ts";
import { connect, createUsers, database, role, serverTests } from "./server.ts";

serverTests("Rebuild", (it) => {
  it.effect.each([
    ["never arrived", "close"],
    ["has written its rows", "loseResponse"],
  ] as const)(
    "restarts without proof from the query log after an insert that %s",
    ([, fault]) =>
      Effect.gen(function* () {
        const p = yield* created();
        const net = yield* faulty(p.url, { match: COPY, fault });
        yield* p.rebuild("run", paused, /Unknown outcome/, net.url);
        const [{ attempt }] = (yield* p.rows(
          `SELECT attempt FROM ${p.backfills} WHERE path LIKE '%/v2/insert/0'`,
        )) as [{ attempt: string }];
        if (fault === "close")
          yield* p.rebuild(
            "resolve",
            [],
            /Cannot prove INSERT outcome.*no record of it, run clickbox rebuild restart events/,
          );
        expect(yield* p.rebuild("status")).toMatchObject({
          reason: expect.stringMatching(/rebuild resolve.*rebuild restart/),
        });
        const old = yield* p.uuid("events_new");
        const asked = yield* p.rebuild("restart");
        expect(asked).toMatchObject({
          state: "confirm",
          next: expect.stringMatching(
            /outcome of an earlier insert is unknown \(batch 0\).*not sent again.*only go into the table that is dropped/,
          ),
        });
        expect(yield* p.uuid("events_new")).toBe(old);
        yield* p.rebuild("restart", ["--confirm", asked.confirmation]);
        expect(yield* p.count("events_new")).toBe(0);
        // Nobody claims to know how it ended.
        expect(
          yield* p.rows(
            `SELECT phase FROM ${p.backfills} WHERE attempt = '${attempt}'`,
          ),
        ).toEqual([{ phase: "started" }]);
        yield* p.finish();
        expect(net.requests.filter((r) => COPY.test(r.sql))).toHaveLength(1);
      }),
  );

  it.effect("restarts a copy that an older version has started", () =>
    Effect.gen(function* () {
      const p = yield* created();
      yield* p.rebuild("run", [...paused, "--batches", "1"]);
      yield* asOldVersion(p);
      // The insert of the old version has an end. Only that of this one is open.
      const net = yield* faulty(p.url, { match: COPY, fault: "close" });
      yield* p.rebuild("run", paused, /Unknown outcome/, net.url);
      const old = yield* p.uuid("events_new");
      yield* p.restart();
      expect(yield* p.uuid("events_new")).not.toBe(old);
      expect(yield* p.count("events_new")).toBe(0);
      yield* p.finish();
    }),
  );

  it.effect("does not restart while such an insert still runs", () =>
    Effect.gen(function* () {
      const p = yield* created();
      const net = yield* faulty(p.url, { match: COPY, fault: "close" });
      yield* p.rebuild("run", paused, /Unknown outcome/, net.url);
      const id = net.requests.find((r) => r.fault)!.queryId!;
      yield* p.command(
        "CREATE TABLE other (n UInt8) ENGINE=MergeTree ORDER BY n",
      );
      const other = yield* connect(p.url);
      const running = other
        .command({
          query:
            "INSERT INTO other SELECT sleepEachRow(1) FROM numbers(60) SETTINGS max_block_size = 1, function_sleep_max_microseconds_per_block = 0",
          query_id: id,
        })
        .catch(() => {});
      yield* p
        .rows(`SELECT 1 FROM system.processes WHERE query_id = '${id}'`)
        .pipe(
          Effect.repeat({
            until: (rows) => rows.length > 0,
            schedule: Schedule.spaced("50 millis"),
          }),
          Effect.timeout("10 seconds"),
        );
      yield* p.rebuild("restart", [], /still running/);
      yield* p.command(`KILL QUERY WHERE query_id = '${id}' SYNC`);
      yield* Effect.promise(() => running);
      yield* p.command("DROP TABLE other");
      yield* p.restart();
      yield* p.finish();
    }),
  );

  it.effect("asks again if an insert started after the approval", () =>
    Effect.gen(function* () {
      const p = yield* created();
      const old = yield* p.uuid("events_new");
      const { confirmation } = yield* p.rebuild("restart");
      // It has read the journal, but not closed the copy yet.
      const closing = yield* hold(p.url, (sql) => CLOSED.test(sql));
      const restart = start(p, closing.url, [
        "rebuild",
        "restart",
        "events",
        "--confirm",
        confirmation,
      ]);
      yield* closing.waiting;
      const slow = yield* hold(p.url, (sql) => COPY.test(sql));
      const run = start(p, slow.url, ["rebuild", "run", "events", ...paused]);
      yield* slow.waiting;
      closing.release();
      expect(yield* Effect.promise(() => restart)).toMatch(
        /Another run has started an insert.*batch 0.*Nothing was dropped/s,
      );
      expect(yield* p.uuid("events_new")).toBe(old);
      // The first approval did not name this insert.
      const asked = yield* p.rebuild("restart", ["--confirm", confirmation]);
      expect(asked).toMatchObject({
        state: "confirm",
        next: expect.stringContaining("earlier insert is unknown (batch 0)"),
      });
      expect(yield* p.uuid("events_new")).toBe(old);
      slow.release();
      yield* Effect.promise(() => run);
      yield* p.restart();
      yield* p.finish();
    }),
  );

  it.effect("does not report a copy as verified after a restart", () =>
    Effect.gen(function* () {
      const p = yield* created();
      // Every check has passed. Only the last row is missing.
      const slow = yield* hold(p.url, (sql) =>
        /"path":"rebuild:[^"]*\/verified"/.test(sql),
      );
      const run = start(p, slow.url, ["rebuild", "run", "events", ...paused]);
      yield* slow.waiting;
      yield* p.restart();
      slow.release();
      const output = yield* Effect.promise(() => run);
      expect(output).toMatch(/restart events has given up this copy/);
      expect(output).not.toContain("migrate apply to swap");
      expect(yield* p.count("events_new")).toBe(0);
      yield* p.finish();
    }),
  );

  it.effect("does not call a copy verified from an old look at it", () =>
    Effect.gen(function* () {
      const p = yield* created();
      yield* p.rebuild("run", paused);
      // It has read the journal and found both tables, but not their parts.
      const slow = yield* hold(p.url, (sql) => /max_block_number/.test(sql));
      const run = start(p, slow.url, ["rebuild", "run", "events", ...paused]);
      yield* slow.waiting;
      yield* p.restart();
      slow.release();
      const output = yield* Effect.promise(() => run);
      expect(output).toMatch(/restart events has given up this copy/);
      expect(output).not.toContain("migrate apply to swap");
      yield* p.finish();
    }),
  );

  it.effect("does not take the table of somebody else for the new copy", () =>
    Effect.gen(function* () {
      const p = yield* created();
      const net = yield* faulty(p.url, { match: DROP, fault: "close" });
      const old = yield* p.uuid("events_new");
      const [{ sql }] = (yield* p.rows(
        "SELECT create_table_query AS sql FROM system.tables WHERE database=currentDatabase() AND name='events_new'",
      )) as [{ sql: string }];
      expect(sql).toContain("events_new");
      yield* p.restart(net.url, /./);
      yield* p.settle;
      yield* p.command(sql);
      const other = yield* p.uuid("events_new");
      yield* p.rebuild(
        "restart",
        [],
        /Something other than Clickbox created this table.*events_new_drop_.*Nothing was dropped/,
      );
      expect(yield* p.uuid("events_new")).toBe(other);
      expect(
        yield* p.rows(
          `SELECT toString(uuid) AS uuid FROM system.tables WHERE database=currentDatabase() AND name LIKE 'events_new_drop_%'`,
        ),
      ).toEqual([{ uuid: old }]);
      yield* p.command("DROP TABLE events_new SYNC");
      yield* p.rebuild("restart");
      yield* p.finish();
    }),
  );

  // Whoever renamed the copy may still need it.
  it.effect.each([
    ["closed, with another events_new", true, true, false, "rename"],
    ["closed, without an events_new", true, false, false, "drop"],
    ["closed, in another database", true, false, true, "rename"],
    ["not closed", false, false, false, "rename"],
  ] as const)(
    "does not replace a copy that somebody renamed: %s",
    ([, closed, other, moved, advice]) =>
      Effect.gen(function* () {
        const p = yield* created();
        yield* p.rebuild("run", [...paused, "--batches", "1"]);
        if (closed) {
          const cut = yield* faulty(p.url, { match: ASIDE, fault: "close" });
          yield* p.restart(cut.url, /./);
          yield* p.settle;
        }
        const [{ sql }] = (yield* p.rows(
          "SELECT create_table_query AS sql FROM system.tables WHERE database=currentDatabase() AND name='events_new'",
        )) as [{ sql: string }];
        const old = yield* p.uuid("events_new");
        const spare = yield* database;
        const [{ name: elsewhere }] = (yield* Effect.promise(() =>
          spare.client
            .query({
              query: "SELECT currentDatabase() AS name",
              format: "JSONEachRow",
            })
            .then((result) => result.json()),
        )) as [{ name: string }];
        const name = moved
          ? `\`${elsewhere}\`.\`backup\``
          : "`events_new_drop_backup`";
        yield* p.command(`RENAME TABLE events_new TO ${name}`);
        if (other) yield* p.command(sql);
        const mine = yield* p.uuid("events_new");
        const net = yield* proxy(p.url);
        yield* p.rebuild(
          "restart",
          [],
          closed
            ? /did not rename it.*rename the copy back: RENAME TABLE.*Or drop/
            : /did not rename it.*rename the copy back: RENAME TABLE(?!.*Or drop)/,
          net.url,
        );
        expect(net.sent(/^\s*(RENAME|DROP|CREATE)\b/)).toHaveLength(0);
        expect(yield* p.uuid("events_new")).toBe(mine);
        // Now do what the error says.
        if (other) yield* p.command("DROP TABLE events_new SYNC");
        if (advice === "drop") yield* p.command(`DROP TABLE ${name} SYNC`);
        else yield* p.command(`RENAME TABLE ${name} TO events_new`);
        const asked = yield* p.rebuild("restart");
        if (advice === "rename") {
          expect(yield* p.uuid("events_new")).toBe(old);
          yield* p.rebuild("restart", ["--confirm", asked.confirmation]);
        }
        expect(yield* p.uuid("events_new")).not.toBe(old);
        yield* p.finish();
      }),
  );

  // The statement itself must fail, whatever the journal says.
  it.effect.skipIf(!createUsers)(
    "sends an insert that writes only to the table it was made for",
    () =>
      Effect.gen(function* () {
        const p = yield* created();
        const net = yield* faulty(p.url, { match: COPY, fault: "close" });
        yield* p.rebuild("run", paused, /Unknown outcome/, net.url);
        const { sql } = net.requests.find((r) => r.fault)!;
        const uuid = (yield* p.uuid("events_new"))!;
        expect(sql).toContain(uuid);
        const user = yield* role(p.url, [
          `ALL ON ${p.database}.*`,
          "SELECT ON system.*",
        ]);
        const refused = Effect.fn(function* (
          query: string,
          settings: ClickHouseSettings = {},
          url = p.url,
        ) {
          const client = yield* connect(url);
          const error = yield* Effect.promise(() =>
            client.command({ query, clickhouse_settings: settings }).then(
              () => "nothing",
              (error) => String(error),
            ),
          );
          expect(error, query).toContain("is not the table that this copy");
          expect(yield* p.count("events_new")).toBe(0);
        });
        const other = sql.replace(uuid, crypto.randomUUID());
        for (const settings of [
          {},
          { empty_result_for_aggregation_by_empty_set: 1 },
          { enable_analyzer: 0 },
          { enable_scalar_subquery_optimization: 0 },
        ] as ClickHouseSettings[])
          yield* refused(other, settings);
        yield* refused(sql.replace(uuid, ""));
        // An account that cannot see the table.
        const policy = "p_" + user.name;
        const admin = yield* connect(p.url);
        yield* Effect.acquireRelease(
          p.command(
            `CREATE ROW POLICY ${policy} ON system.tables FOR SELECT USING NOT (database = '${p.database}' AND name = 'events_new') TO ${user.name}`,
          ),
          () =>
            Effect.promise(() =>
              admin
                .command({
                  query: `DROP ROW POLICY IF EXISTS ${policy} ON system.tables`,
                })
                .catch(() => {}),
            ),
        );
        yield* refused(sql, {}, user.url);
        // Nor one that reads no rows.
        yield* p.command("TRUNCATE TABLE events");
        yield* refused(other);
      }),
  );
});
