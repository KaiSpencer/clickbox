import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { clickboxJson } from "./fixtures.ts";
import { proxy } from "./proxy.ts";
import { connect, createUsers, fixture, role, serverTests } from "./server.ts";

// Settings of the user can cut a result short without an error. With a part of
// the history, a statement looks pending although it was applied.
serverTests("Journals and user settings", (it) => {
  const test = it.effect.skipIf(!createUsers);
  const project = Effect.gen(function* () {
    const p = yield* fixture;
    const admin = yield* connect(p.url);
    const run = (
      url: string,
      args: string[],
      failure?: RegExp,
    ): Effect.Effect<any> =>
      clickboxJson([...args, p.migrations], url, failure, p.dir) as any;
    return {
      ...p,
      run,
      history: p.rows(
        `SELECT path, attempt, phase FROM ${p.journal} WHERE database_name = currentDatabase() ORDER BY recorded_at, phase DESC`,
      ) as Effect.Effect<{ path: string; attempt: string; phase: string }[]>,
      user: Effect.fn(function* (settings?: string, grants?: string[]) {
        const user = yield* role(
          p.url,
          grants ?? [
            `ALL ON ${p.database}.*`,
            "SELECT ON system.*",
            `SELECT, INSERT, CREATE TABLE ON ${p.journal}`,
            `SELECT ON ${p.backfills}`,
            "CREATE DATABASE ON clickbox.*",
          ],
        );
        if (settings)
          yield* Effect.promise(() =>
            admin.command({
              query: `ALTER USER ${user.name} SETTINGS ${settings}`,
            }),
          );
        return user.url;
      }),
    };
  });
  const seeded = Effect.gen(function* () {
    const p = yield* project;
    yield* p.addMigration("seed", "INSERT INTO events VALUES (1)");
    yield* p.run(p.url, ["migrate", "apply"]);
    return p;
  });

  test("does not send an applied INSERT again", () =>
    Effect.gen(function* () {
      const p = yield* seeded;
      const url = yield* p.user("limit = 2, max_threads = 1");
      expect(yield* p.run(url, ["migrate", "plan"])).toMatchObject({
        pending: 0,
      });
      expect(yield* p.run(url, ["migrate", "apply"])).toEqual({ applied: [] });
      expect(yield* p.rows("SELECT id FROM events")).toEqual([{ id: 1 }]);
    }));

  test("records the duration and the table", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const url = yield* p.user("limit = 1");
      yield* p.run(url, ["migrate", "apply"]);
      expect(
        yield* p.rows(
          `SELECT max(notEmpty(table_ids)) AS ids, max(isNotNull(duration_ms)) AS duration FROM ${p.journal}`,
        ),
      ).toEqual([{ ids: 1, duration: 1 }]);
    }));

  test("does not record a refused attempt as done", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.addMigration("a", "ALTER TABLE events ADD COLUMN a String");
      const weak = yield* p.user(undefined, [
        `SELECT ON ${p.database}.*`,
        "SELECT ON system.*",
        `SELECT, INSERT, CREATE TABLE ON ${p.journal}`,
        `SELECT ON ${p.backfills}`,
        "CREATE DATABASE ON clickbox.*",
      ]);
      yield* p.run(weak, ["migrate", "apply"], /ACCESS_DENIED/);
      yield* p.run(p.url, ["migrate", "apply"]);
      const history = yield* p.history;
      const refused = history.findIndex((e) => e.phase === "failed");
      expect(refused).toBeGreaterThan(0);
      // The result ends just before the row that says so.
      const url = yield* p.user(`limit = ${refused}, max_threads = 1`);
      expect(yield* p.run(url, ["migrate", "status"])).toMatchObject({
        pending: 0,
      });
      yield* p.run(
        url,
        ["migrate", "resolve", history[refused]!.attempt],
        /Expected the exact unresolved attempt ID/,
      );
      expect(yield* p.history).toEqual(history);
    }));

  const refuses = Effect.fn(function* (settings: string, refusal: RegExp) {
    const p = yield* seeded;
    const history = yield* p.history;
    yield* p.addMigration("a", "ALTER TABLE events ADD COLUMN a String");
    const net = yield* proxy(yield* p.user(settings));
    yield* p.run(net.url, ["migrate", "status"], refusal);
    yield* p.run(net.url, ["migrate", "apply"], refusal);
    expect(net.sent(/^\s*(INSERT|CREATE|ALTER|DROP)\b/)).toEqual([]);
    expect(yield* p.history).toEqual(history);
  });
  test("names a wrong setting that it may not change", () =>
    refuses(
      "read_overflow_mode = 'break' READONLY",
      /Set read_overflow_mode = 'throw' \(now 'break'\) for this user/,
    ));
  for (const settings of [
    "offset = 1",
    "additional_result_filter = 'phase != \\'verified\\''",
  ])
    test(`stops with ${settings}`, () =>
      refuses(settings, /remove the row.*Set offset, page, filter,/));
  test("changes a wrong setting for a read-only user", () =>
    Effect.gen(function* () {
      const p = yield* seeded;
      const url = yield* p.user("read_overflow_mode = 'break', readonly = 2");
      expect(yield* p.run(url, ["migrate", "status"])).toMatchObject({
        pending: 0,
      });
    }));
  // Only newer servers know these.
  for (const [setting, settings, refusal] of [
    ["page", "page = 1 READONLY, limit = 2 READONLY"],
    ["page", "page = 2, limit = 2", /remove the row/],
    ["filter", "filter = 'blockSize() = 1'"],
    ["filter", "filter = 'blockSize() = 2'", /remove the row/],
  ] as const)
    test(`with ${settings}: ${refusal ? "stops" : "works"}`, () =>
      Effect.gen(function* () {
        const p = yield* seeded;
        const known = yield* p.rows(
          `SELECT 1 FROM system.settings WHERE name = '${setting}'`,
        );
        if (!known.length) return;
        if (refusal) return yield* refuses(settings, refusal);
        const url = yield* p.user(settings);
        expect(yield* p.run(url, ["migrate", "status"])).toMatchObject({
          applied: 2,
          pending: 0,
        });
      }));

  test("works for a user who may not change these settings", () =>
    Effect.gen(function* () {
      const p = yield* seeded;
      const url = yield* p.user(
        "limit = 1000 READONLY, result_overflow_mode = 'break' READONLY, skip_unavailable_shards = 1 READONLY, use_query_cache = 0 READONLY, read_overflow_mode = 'throw' READONLY, use_query_condition_cache = 1 READONLY, optimize_use_projections = 1 READONLY",
      );
      yield* p.addMigration("a", "ALTER TABLE events ADD COLUMN a String");
      expect(yield* p.run(url, ["migrate", "status"])).toMatchObject({
        pending: 1,
      });
      const { applied } = yield* p.run(url, ["migrate", "apply"]);
      expect(applied).toHaveLength(1);
    }));
});
