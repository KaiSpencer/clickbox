import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { clickboxJson } from "./fixtures.ts";
import { held } from "./proxy.ts";
import { connect, emptyProject, serverTests } from "./server.ts";

// A migration can create a materialized view and drop it in the same run. The
// approval says that this deletes no rows, so it must not drop another view that
// took the name in between and keeps rows of its own.
const own =
  "CREATE MATERIALIZED VIEW v ENGINE = MergeTree ORDER BY id AS SELECT id FROM t";
const rows = "INSERT INTO t VALUES (42)";
const swap = ["DROP VIEW v", own, rows];

const project = Effect.fn("NewView.project")(function* (
  statements: readonly string[],
) {
  const p = yield* emptyProject;
  yield* p.addMigration(
    "tables",
    "CREATE TABLE t (id UInt32) ENGINE = MergeTree ORDER BY id;\nCREATE TABLE d (id UInt32) ENGINE = MergeTree ORDER BY id",
  );
  yield* p.exec(["migrate", "apply"]);
  yield* p.addMigration("view", statements.join(";\n"));
  const { confirmation } = yield* p.exec(["migrate", "plan"]);
  const apply = (url: string, failure?: RegExp) =>
    clickboxJson(
      [
        "migrate",
        "apply",
        p.migrations,
        // A plan that needs no approval has none.
        ...(confirmation ? ["--confirm", confirmation] : []),
      ],
      url,
      failure,
      p.cwd,
    );
  const run = (changes: readonly string[]) =>
    Effect.forEach(changes, (sql) => p.command(sql));
  const race = (match: RegExp, changes: readonly string[], failure?: RegExp) =>
    held(p.url, [[match, run(changes)]], (url) => apply(url, failure));
  return { ...p, apply, run, race };
});
// The journal entry of the second statement, which is sent before it.
const second = /#0*2"[^]*"phase":"started"/;

serverTests("What a run creates and then drops", (it) => {
  it.effect("a view is dropped", () =>
    Effect.gen(function* () {
      const p = yield* project([
        "CREATE MATERIALIZED VIEW v TO d AS SELECT id FROM t",
        "DROP VIEW v",
      ]);
      yield* p.race(second, []);
      expect(yield* p.rows("SHOW TABLES")).toEqual([
        { name: "d" },
        { name: "t" },
      ]);
    }),
  );

  it.effect("a view with rows that took the name stays", () =>
    Effect.gen(function* () {
      const p = yield* project([
        "CREATE MATERIALIZED VIEW v TO d AS SELECT id FROM t",
        "DROP VIEW v",
      ]);
      const slow = yield* p.race(
        second,
        swap,
        /v is not the view that was planned.* This statement was not sent/,
      );
      expect(slow.requests.some((r) => r.sql.startsWith("DROP"))).toBe(false);
      expect(yield* p.rows("SELECT id FROM v")).toEqual([{ id: 42 }]);
    }),
  );

  it.effect("a view with rows that IF NOT EXISTS kept stays", () =>
    Effect.gen(function* () {
      const p = yield* project([
        "CREATE MATERIALIZED VIEW IF NOT EXISTS v TO d AS SELECT id FROM t",
        "DROP VIEW v",
      ]);
      const slow = yield* p.race(
        /^CREATE MATERIALIZED VIEW/,
        [own, rows],
        /v is not the view from your migrations, because it has no TO table/,
      );
      expect(slow.requests.some((r) => r.sql.startsWith("DROP"))).toBe(false);
      expect(yield* p.rows("SELECT id FROM v")).toEqual([{ id: 42 }]);
    }),
  );

  const table =
    "CREATE TABLE x (id UInt32, c UInt8) ENGINE = MergeTree ORDER BY id";
  for (const drop of [
    "DROP TABLE x",
    "ALTER TABLE x DROP COLUMN c",
    "ALTER TABLE x DROP COLUMN c, ADD COLUMN e UInt8",
  ])
    it.effect(`a table that took the name keeps its rows: ${drop}`, () =>
      Effect.gen(function* () {
        const p = yield* project([table, drop]);
        yield* p.race(
          second,
          ["DROP TABLE x", table, "INSERT INTO x VALUES (42, 7)"],
          /x was replaced after approval.* This statement was not sent/,
        );
        expect(yield* p.rows("SELECT id, c FROM x")).toEqual([
          { id: 42, c: 7 },
        ]);
      }),
    );
  // These would delete no rows, but their outcome was unknown afterwards.
  for (const change of [
    "ALTER TABLE x MODIFY TTL toDate(c) + INTERVAL 1 DAY",
    "ALTER TABLE x MODIFY COLUMN c UInt16",
    "ALTER TABLE x COMMENT COLUMN c 'note'",
    "ALTER TABLE x ADD COLUMN e UInt8",
    "RENAME TABLE x TO y",
  ])
    it.effect(`another table is not changed: ${change}`, () =>
      Effect.gen(function* () {
        const p = yield* project([table, change]);
        const slow = yield* p.race(
          second,
          ["DROP TABLE x", table, "INSERT INTO x VALUES (42, 7)"],
          /x was replaced after approval.* This statement was not sent/,
        );
        expect(slow.requests.some((r) => r.sql === change)).toBe(false);
        expect(yield* p.rows("SELECT id, c FROM x")).toEqual([
          { id: 42, c: 7 },
        ]);
        // The attempt did not stay open.
        const status = yield* p.exec(["migrate", "status"]);
        expect(status).toMatchObject({ pending: 1 });
        expect(status).not.toHaveProperty("blocked");
      }),
    );
  for (const change of [
    "ALTER TABLE d COMMENT COLUMN id 'note'",
    "ALTER TABLE d ADD COLUMN e UInt8",
    "ALTER TABLE d ADD COLUMN IF NOT EXISTS e UInt8",
    "ALTER TABLE d ADD COLUMN e UInt8, COMMENT COLUMN id 'note'",
  ])
    it.effect(
      `a table from an earlier run without an approval: ${change}`,
      () =>
        Effect.gen(function* () {
          const p = yield* project([change]);
          expect(yield* p.exec(["migrate", "plan"])).not.toHaveProperty(
            "confirmation",
          );
          const slow = yield* p.race(
            /_view[^]*"phase":"started"/,
            [
              "DROP TABLE d",
              "CREATE TABLE d (id UInt32) ENGINE = MergeTree ORDER BY id",
            ],
            /d was replaced after approval.* This statement was not sent/,
          );
          expect(slow.requests.some((r) => r.sql.startsWith("ALTER"))).toBe(
            false,
          );
          const status = yield* p.exec(["migrate", "status"]);
          expect(status).toMatchObject({ pending: 1 });
          expect(status).not.toHaveProperty("blocked");
        }),
    );
  // How Clickbox asks which table has a name.
  const asks = /^SELECT toString\(uuid\) AS uuid FROM system\.tables WHERE/;
  const started = /_view[^]*"phase":"started"/;
  it.effect("a table that was missing for a moment", () =>
    Effect.gen(function* () {
      const p = yield* project(["ALTER TABLE d ADD COLUMN e UInt8"]);
      const slow = yield* held(
        p.url,
        [
          [asks, p.run(["DROP TABLE d"])],
          [
            started,
            p.run([
              "CREATE TABLE d (id UInt32) ENGINE = MergeTree ORDER BY id",
            ]),
          ],
        ],
        (url) =>
          p.apply(
            url,
            /d was replaced after approval.* This statement was not sent/,
          ),
      );
      expect(slow.requests.some((r) => r.sql.startsWith("ALTER"))).toBe(false);
      expect(yield* p.exec(["migrate", "status"])).not.toHaveProperty(
        "blocked",
      );
    }),
  );
  it.effect("a table that was another one for a moment", () =>
    Effect.gen(function* () {
      const p = yield* project(["ALTER TABLE d COMMENT COLUMN id 'note'"]);
      const swap = p.run(["EXCHANGE TABLES t AND d"]);
      let asked = 0;
      // The questions before the run, before the journal entry and before the
      // statement. The attempt must record the table that gets the statement.
      yield* held(
        p.url,
        [
          [(r) => asks.test(r.sql) && ++asked === 3, swap],
          [started, swap],
        ],
        p.apply,
      );
      expect(yield* p.exec(["migrate", "status"])).toMatchObject({
        pending: 0,
      });
    }),
  );
  it.effect("a view that refreshes does not replace the rows of another", () =>
    Effect.gen(function* () {
      const change =
        "CREATE MATERIALIZED VIEW r REFRESH EVERY 1 YEAR TO x AS SELECT id, toUInt8(1) AS c FROM t";
      const p = yield* project([table, change]);
      const slow = yield* p.race(
        second,
        ["DROP TABLE x", table, "INSERT INTO x VALUES (42, 7)"],
        /x was replaced after approval.* This statement was not sent/,
      );
      expect(slow.requests.some((r) => r.sql === change)).toBe(false);
      expect(yield* p.rows("SELECT id, c FROM x")).toEqual([{ id: 42, c: 7 }]);
    }),
  );
  it.effect("another view gets no new query", () =>
    Effect.gen(function* () {
      const change = "ALTER TABLE v MODIFY QUERY SELECT id + 1 AS id FROM t";
      const p = yield* project([
        "CREATE MATERIALIZED VIEW v TO d AS SELECT id FROM t",
        change,
      ]);
      const slow = yield* p.race(
        second,
        swap,
        /v was replaced after approval.* This statement was not sent/,
      );
      expect(slow.requests.some((r) => r.sql === change)).toBe(false);
      expect(yield* p.rows("SELECT id FROM v")).toEqual([{ id: 42 }]);
    }),
  );
  it.effect("a table from an earlier run, too", () =>
    Effect.gen(function* () {
      const p = yield* project(["DROP TABLE d"]);
      yield* p.race(
        /_view[^]*"phase":"started"/,
        [
          "DROP TABLE d",
          "CREATE TABLE d (id UInt32) ENGINE = MergeTree ORDER BY id",
          rows.replace(" t ", " d "),
        ],
        /d was replaced after approval.* This statement was not sent/,
      );
      expect(yield* p.rows("SELECT id FROM d")).toEqual([{ id: 42 }]);
    }),
  );

  // An external target may not allow databases without table UUIDs.
  if (!process.env.CLICKBOX_E2E_URL)
    it.effect("a view with rows stays where nothing has a UUID", () =>
      Effect.gen(function* () {
        const p = yield* emptyProject;
        const admin = yield* connect(p.url);
        const send = (query: string) =>
          Effect.tryPromise(() =>
            admin.command({
              query,
              clickhouse_settings: { allow_deprecated_database_ordinary: 1 },
            }),
          );
        const name = "cb_ordinary_" + crypto.randomUUID().replaceAll("-", "");
        yield* Effect.acquireRelease(
          send(`CREATE DATABASE ${name} ENGINE = Ordinary`),
          () => Effect.orDie(send(`DROP DATABASE ${name}`)),
        );
        const target = new URL(p.url);
        target.pathname = "/" + name;
        yield* p.addMigration(
          "tables",
          "CREATE TABLE t (id UInt32) ENGINE = MergeTree ORDER BY id;\nCREATE TABLE d (id UInt32) ENGINE = MergeTree ORDER BY id;\nCREATE MATERIALIZED VIEW v TO d AS SELECT id FROM t",
        );
        const run = (args: string[], failure?: RegExp, url = target.href) =>
          clickboxJson([...args, p.migrations], url, failure, p.cwd);
        yield* run(["migrate", "apply"]);
        yield* p.addMigration("drop", "DROP VIEW v");
        const { confirmation } = yield* run(["migrate", "plan"]);
        const there = yield* connect(target.href);
        const slow = yield* held(
          target.href,
          [
            [
              /_drop[^]*"phase":"started"/,
              Effect.forEach(swap, (query) =>
                Effect.tryPromise(() => there.command({ query })),
              ),
            ],
          ],
          (url) =>
            run(
              ["migrate", "apply", "--confirm", confirmation],
              /v is not the view from your migrations.* This statement was not sent/,
              url,
            ),
        );
        expect(slow.requests.some((r) => r.sql.startsWith("DROP"))).toBe(false);
        expect(yield* p.rows(`SELECT id FROM ${name}.v`)).toEqual([{ id: 42 }]);
      }),
    );
});
