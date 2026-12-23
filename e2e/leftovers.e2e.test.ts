import { join } from "node:path";
import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { clickbox, clickboxJson } from "./fixtures.ts";
import { proxy } from "./proxy.ts";
import {
  connect,
  createUsers,
  emptyProject,
  role,
  serverTests,
} from "./server.ts";

const table = (rest: string) =>
  `CREATE TABLE t (id UInt64, a UInt64, b UInt64${rest}) ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=100`;
const index = (column: string) => `INDEX x ${column} TYPE minmax GRANULARITY 1`;
const projection = (column: string) =>
  `PROJECTION p (SELECT id, a, b ORDER BY ${column})`;
const DROP = /^ALTER TABLE t DROP INDEX x/;

// The rows with b = 5 are in every granule, and those with a = 5 in one.
const project = Effect.fnUntraced(function* (rest: string) {
  const p = yield* emptyProject;
  const at =
    (url: string) =>
    (args: string[], failure?: RegExp): Effect.Effect<any> =>
      clickboxJson([...args, p.migrations], url, failure, p.cwd) as any;
  const apply = (url = p.url, failure?: RegExp) =>
    Effect.gen(function* () {
      const { confirmation } = yield* at(p.url)(["migrate", "plan"]);
      return yield* at(url)(
        [
          "migrate",
          "apply",
          ...(confirmation ? ["--confirm", confirmation] : []),
        ],
        failure,
      );
    });
  yield* p.addMigration("create", table(rest));
  yield* apply();
  yield* p.command(
    "INSERT INTO t (id, a, b) SELECT number, number, number % 7 FROM numbers(10000)",
  );
  const unfinished = p
    .rows(
      "SELECT command FROM system.mutations WHERE database=currentDatabase() AND NOT is_done",
    )
    .pipe(Effect.map((rows) => rows.length));
  const until = (n: number) =>
    Effect.gen(function* () {
      while ((yield* unfinished) !== n) yield* Effect.sleep("50 millis");
    });
  return {
    ...p,
    at,
    apply,
    until,
    // The number of rows that a query with the index finds.
    found: Effect.map(
      p.rows("SELECT toUInt32(count()) AS n FROM t WHERE b = 5"),
      (rows) => (rows as { n: number }[])[0]!.n,
    ),
    // Apply what is pending, and give what it printed.
    applied: (url = p.url) =>
      Effect.gen(function* () {
        const { confirmation } = yield* at(p.url)(["migrate", "plan"]);
        const result = yield* clickbox(
          [
            "migrate",
            "apply",
            ...(confirmation ? ["--confirm", confirmation] : []),
            p.migrations,
          ],
          url,
          p.cwd,
        );
        expect(result.exitCode).toBeFalsy();
        return result;
      }),
    // What a restart of the server does to a table.
    reload: Effect.andThen(
      p.command("DETACH TABLE t SYNC"),
      p.command("ATTACH TABLE t"),
    ),
    // Run this statement, and stop its cleanup.
    interrupted: (
      sql: string,
      meanwhile: Effect.Effect<unknown> = Effect.void,
    ) =>
      Effect.gen(function* () {
        yield* p.command("SYSTEM STOP MERGES t");
        yield* p.command(sql + " SETTINGS alter_sync=0");
        yield* meanwhile;
        yield* p.command(
          "KILL MUTATION WHERE database=currentDatabase() AND table='t'",
        );
        yield* p.command("SYSTEM START MERGES t");
      }),
    // Hold back the cleanup for a while, and tell whether it was let go.
    held: Effect.gen(function* () {
      yield* p.command("SYSTEM STOP MERGES t");
      const state = { released: false };
      yield* Effect.forkScoped(
        Effect.gen(function* () {
          yield* until(1);
          yield* Effect.sleep("2 seconds");
          state.released = true;
          yield* p.command("SYSTEM START MERGES t");
        }),
      );
      return state;
    }),
    clean: Effect.gen(function* () {
      expect(yield* at(p.url)(["migrate", "status"])).toMatchObject({
        pending: 0,
      });
      expect(yield* at(p.url)(["schema", "diff"])).toMatchObject({
        changes: [],
      });
    }),
  };
});
type Project = Effect.Success<ReturnType<typeof project>>;

const system = {
  mutations: "SELECT ON system.mutations",
  columns: "SELECT ON system.parts_columns",
};
const account = Effect.fnUntraced(function* (
  p: Project,
  settings?: string,
  grants: readonly string[] = [],
) {
  const user = yield* role(p.url, [
    `ALL ON ${p.database}.*`,
    `SELECT, INSERT, CREATE TABLE ON ${p.journal}`,
    "CREATE DATABASE ON clickbox.*",
    ...grants,
  ]);
  if (settings) {
    const admin = yield* connect(p.url);
    yield* Effect.promise(() =>
      admin.command({ query: `ALTER USER ${user.name} SETTINGS ${settings}` }),
    );
  }
  return user.url;
});
const sync = (url: string, value: 0 | 1 = 0) => {
  const target = new URL(url);
  target.searchParams.set("clickhouse_setting_alter_sync", String(value));
  return target.href;
};
const REPAIR =
  "OPTIMIZE TABLE t FINAL SETTINGS optimize_skip_merged_partitions = 0, optimize_throw_if_noop = 1";
const B = 1428;

serverTests("files of dropped columns and indexes", (it) => {
  it.effect.runIf(createUsers)(
    "apply waits for a dropped index before it adds one with the same name",
    () =>
      Effect.gen(function* () {
        const p = yield* project(", " + index("a"));
        yield* p.addMigration(
          "replace",
          `ALTER TABLE t DROP INDEX x;\nALTER TABLE t ADD ${index("b")}`,
        );
        const url = yield* account(p, "alter_sync = 0", [
          system.mutations,
          "SELECT ON system.parts",
          "SELECT ON system.data_skipping_indices",
        ]);
        const state = yield* p.held;
        yield* p.apply(url);
        expect(state.released).toBe(true);
        expect(yield* p.found).toBe(B);
        yield* p.clean;
      }),
  );

  it.effect("push waits for a dropped index too", () =>
    Effect.gen(function* () {
      const p = yield* project(", " + index("a"));
      yield* p.fs.remove(p.dir + "/schema/events.sql");
      yield* p.file("schema/t.sql", table(", " + index("b")));
      const push = ["schema", "push"];
      const { confirmation } = yield* p.at(p.url)(push);
      const state = yield* p.held;
      yield* p.at(sync(p.url))([...push, "--confirm", confirmation]);
      expect(state.released).toBe(true);
      expect(yield* p.found).toBe(B);
    }),
  );

  it.effect("restore does not add an index while its files are deleted", () =>
    Effect.gen(function* () {
      const p = yield* project(", " + index("b"));
      yield* p.command("SYSTEM STOP MERGES t");
      yield* p.command("ALTER TABLE t DROP INDEX x SETTINGS alter_sync=0");
      const restore = ["schema", "restore"];
      const { confirmation } = yield* p.at(p.url)(restore);
      yield* p.at(p.url)(
        [...restore, "--confirm", confirmation],
        /still deleting the files of a dropped index of t.*This statement was not sent/s,
      );
      yield* p.command("SYSTEM START MERGES t");
      yield* p.until(0);
      yield* p.at(p.url)([...restore, "--confirm", confirmation]);
      expect(yield* p.found).toBe(B);
      yield* p.clean;
    }),
  );

  for (const lost of ["connection", "timeout"] as const)
    it.effect(`a dropped index after a lost ${lost} is never sent again`, () =>
      Effect.gen(function* () {
        const p = yield* project(", " + index("a"));
        yield* p.addMigration("drop", "ALTER TABLE t DROP INDEX x");
        yield* p.command("SYSTEM STOP MERGES t");
        const link = yield* proxy(
          p.url,
          lost === "connection" ? { idleMs: 3000 } : {},
        );
        const url = new URL(sync(link.url));
        if (lost === "timeout") url.searchParams.set("request_timeout", "3000");
        yield* p.apply(url.href, /Unknown outcome for attempt/);
        expect(link.sent(DROP)).toHaveLength(1);
        const status = yield* p.at(p.url)(["migrate", "status"]);
        expect(status).toMatchObject({ blocked: true });
        const resolve = ["migrate", "resolve", status.attempt];
        yield* p.addMigration("add", `ALTER TABLE t ADD ${index("b")}`);
        yield* p.at(p.url)(
          resolve,
          /still deleting the files of a dropped index of t/,
        );
        yield* p.at(link.url)(
          ["migrate", "apply"],
          /Unknown outcome for attempt/,
        );
        expect(link.sent(DROP)).toHaveLength(1);
        expect(link.sent(/ADD INDEX/)).toHaveLength(0);
        if (lost === "connection") {
          yield* p.command("SYSTEM START MERGES t");
          yield* p.until(0);
        } else {
          yield* p.command(
            "KILL MUTATION WHERE database=currentDatabase() AND table='t'",
          );
          yield* p.command("SYSTEM START MERGES t");
          yield* p.at(p.url)(
            resolve,
            /t still has the files of an index.*run OPTIMIZE TABLE t FINAL/,
          );
          yield* p.command(REPAIR);
        }
        yield* p.at(p.url)(resolve);
        yield* p.apply();
        expect(yield* p.found).toBe(B);
        yield* p.clean;
      }),
    );

  it.effect("refuses an index name whose cleanup was stopped", () =>
    Effect.gen(function* () {
      const p = yield* project(", " + index("a"));
      yield* p.addMigration("drop", "ALTER TABLE t DROP INDEX x");
      yield* p.apply();
      yield* p.command(`ALTER TABLE t ADD ${index("a")}`);
      yield* p.command(
        "ALTER TABLE t MATERIALIZE INDEX x SETTINGS mutations_sync=1",
      );
      yield* p.interrupted("ALTER TABLE t DROP INDEX x");
      yield* p.addMigration("add", `ALTER TABLE t ADD ${index("b")}`);
      yield* p.apply(p.url, /OPTIMIZE TABLE t FINAL.*was not sent/s);
      // Another name does not read the files.
      yield* p.command("ALTER TABLE t ADD INDEX y b TYPE minmax GRANULARITY 1");
      expect(yield* p.found).toBe(B);
      yield* p.command("ALTER TABLE t DROP INDEX y");
      yield* p.command(REPAIR);
      yield* p.apply();
      expect(yield* p.found).toBe(B);
      yield* p.clean;
    }),
  );

  // ClickHouse writes this name into system.mutations with escapes.
  it.effect("waits for a dropped index with a quoted name", () =>
    Effect.gen(function* () {
      const p = yield* project("");
      const add = "ALTER TABLE t ADD INDEX `x\\`y` b TYPE minmax GRANULARITY 1";
      yield* p.command(add);
      yield* p.command("SYSTEM STOP MERGES t");
      yield* p.command(
        "ALTER TABLE t DROP INDEX `x\\`y` SETTINGS alter_sync=0",
      );
      yield* p.addMigration("add", add);
      yield* p.apply(p.url, /still deleting the files of a dropped index of t/);
      yield* p.command("SYSTEM START MERGES t");
      yield* p.until(0);
      yield* p.apply();
      expect(yield* p.found).toBe(B);
    }),
  );

  it.effect("finds files that no migration left behind", () =>
    Effect.gen(function* () {
      const p = yield* project("");
      yield* p.command(`ALTER TABLE t ADD ${index("a")}`);
      // One merged part, which OPTIMIZE can skip.
      yield* p.command("OPTIMIZE TABLE t FINAL");
      yield* p.command(
        "ALTER TABLE t MATERIALIZE INDEX x SETTINGS mutations_sync=1",
      );
      yield* p.interrupted("ALTER TABLE t DROP INDEX x");
      yield* p.addMigration("add", `ALTER TABLE t ADD ${index("b")}`);
      yield* p.apply(
        p.url,
        new RegExp(
          `files of an index that it no longer defines.*run ${REPAIR}, which`,
          "s",
        ),
      );
      const url = new URL(p.url);
      url.searchParams.set(
        "clickhouse_setting_optimize_skip_merged_partitions",
        "1",
      );
      const skipping = yield* connect(url.href);
      const repair = (query: string) =>
        Effect.promise(() => skipping.command({ query }));
      yield* repair("OPTIMIZE TABLE t FINAL");
      yield* p.apply(p.url, /files of an index that it no longer defines/);
      yield* repair(REPAIR);
      yield* p.apply();
      expect(yield* p.found).toBe(B);
      yield* p.clean;
    }),
  );

  it.effect("does not advise a rewrite that deletes a renamed column", () =>
    Effect.gen(function* () {
      const p = yield* project(", " + index("b"));
      yield* p.addMigration(
        "both",
        "ALTER TABLE t RENAME COLUMN a TO d, DROP INDEX x",
      );
      yield* p.apply();
      yield* p.command("ALTER TABLE t RENAME COLUMN d TO a");
      yield* p.command(`ALTER TABLE t ADD ${index("b")}`);
      yield* p.command(
        "ALTER TABLE t MATERIALIZE INDEX x SETTINGS mutations_sync=1",
      );
      yield* p.interrupted("ALTER TABLE t RENAME COLUMN a TO d, DROP INDEX x");
      // Nothing is sent for this one, so it does not hide the rename.
      yield* p.addMigration(
        "again",
        `ALTER TABLE t DROP COLUMN IF EXISTS a;\nALTER TABLE t ADD ${index("b")}`,
      );
      yield* p.apply(
        p.url,
        /stored values of a, which.*repair the rename first/s,
      );
    }),
  );

  // For a table that already has the new index.
  it.effect("the documented repairs give the right rows and values", () =>
    Effect.gen(function* () {
      const p = yield* project(", c UInt64 DEFAULT 42, " + index("a"));
      yield* p.interrupted("ALTER TABLE t DROP INDEX x");
      yield* p.command(`ALTER TABLE t ADD ${index("b")}`);
      expect(yield* p.found).toBeLessThan(B);
      yield* p.command("ALTER TABLE t CLEAR INDEX x SETTINGS mutations_sync=2");
      yield* p.command(
        "ALTER TABLE t MATERIALIZE INDEX x SETTINGS mutations_sync=2",
      );
      expect(yield* p.found).toBe(B);
      const values = p.rows("SELECT DISTINCT toUInt32(c) AS c FROM t");
      yield* p.interrupted("ALTER TABLE t DROP COLUMN c");
      yield* p.command("ALTER TABLE t ADD COLUMN c UInt64 DEFAULT 7");
      expect(yield* values).toEqual([{ c: 42 }]);
      yield* p.command(
        "ALTER TABLE t CLEAR COLUMN c SETTINGS mutations_sync=2",
      );
      expect(yield* values).toEqual([{ c: 7 }]);
    }),
  );

  it.effect("refuses a column name whose old values are still there", () =>
    Effect.gen(function* () {
      const p = yield* project(", c UInt64 DEFAULT 42");
      yield* p.addMigration("drop", "ALTER TABLE t DROP COLUMN c");
      yield* p.apply();
      yield* p.command("ALTER TABLE t ADD COLUMN c UInt64 DEFAULT 42");
      yield* p.command(
        "ALTER TABLE t MATERIALIZE COLUMN c SETTINGS mutations_sync=1",
      );
      yield* p.interrupted("ALTER TABLE t DROP COLUMN c");
      yield* p.addMigration(
        "add",
        "ALTER TABLE t ADD COLUMN c UInt64 DEFAULT 7",
      );
      yield* p.apply(
        p.url,
        /values of an earlier column c.*stored values of c,.*repair the rename first.*OPTIMIZE TABLE t FINAL/s,
      );
      yield* p.command(REPAIR);
      yield* p.apply();
      expect(yield* p.rows("SELECT DISTINCT toUInt32(c) AS c FROM t")).toEqual([
        { c: 7 },
      ]);
      yield* p.clean;
    }),
  );

  // [what is dropped, the reason]
  it.effect.each<readonly [string, RegExp]>([
    ["COLUMN `x\\xFF`", /still has the values of an earlier column/],
    ["PROJECTION `x\\xFF`", /files of an earlier projection/],
  ])("tells the files of %s from those of another name", ([object, reason]) =>
    Effect.gen(function* () {
      const p = yield* project("");
      const add = (byte: string) =>
        `ALTER TABLE t ADD ${object.replace("FF", byte)} ${object.startsWith("COLUMN") ? "UInt8 DEFAULT 1" : "(SELECT a ORDER BY a)"}`;
      yield* p.command(add("FF"));
      yield* p.command("INSERT INTO t (id, a, b) VALUES (1, 1, 1)");
      yield* p.interrupted("ALTER TABLE t DROP " + object);
      const same = yield* p.addMigration("same", add("FF"));
      yield* p.apply(p.url, reason);
      yield* p.fs.remove(join(p.migrations, same), { recursive: true });
      yield* p.addMigration("other", add("FE"));
      yield* p.apply();
      yield* p.clean;
    }),
  );

  it.effect("keeps the only copy of a column whose rename was stopped", () =>
    Effect.gen(function* () {
      const p = yield* project("");
      yield* p.addMigration("rename", "ALTER TABLE t RENAME COLUMN a TO d");
      yield* p.apply();
      yield* p.command("ALTER TABLE t RENAME COLUMN d TO a");
      yield* p.interrupted("ALTER TABLE t RENAME COLUMN a TO d");
      const sum = p.rows("SELECT toUInt32(sum(d)) AS n FROM t");
      expect(yield* sum).toEqual([{ n: 0 }]);
      yield* p.addMigration("add", "ALTER TABLE t ADD COLUMN a UInt64");
      yield* p.apply(
        p.url,
        /stored values of a,.*only copy.*repair the rename first/s,
      );
      // The repair in the recovery guide.
      yield* p.command("INSERT INTO t (id, d) VALUES (20000, 1)");
      yield* p.command("SYSTEM STOP MERGES t");
      const waiting = (table: string) =>
        p.rows(
          `SELECT command FROM system.mutations WHERE database = currentDatabase() AND table = '${table}' AND NOT is_done UNION ALL SELECT name FROM system.parts WHERE database = currentDatabase() AND table = '${table}' AND active AND startsWith(name, 'patch-')`,
        );
      // It finds a lightweight update and a mutation that still wait.
      yield* p.command(
        "CREATE TABLE w (id UInt64, d UInt64) ENGINE=MergeTree ORDER BY id SETTINGS enable_block_number_column=1, enable_block_offset_column=1",
      );
      yield* p.command("INSERT INTO w VALUES (1, 1)");
      yield* p.command("SYSTEM STOP MERGES w");
      yield* p.command("UPDATE w SET d = 2 WHERE id = 1");
      expect(yield* waiting("w")).toHaveLength(1);
      yield* p.command("ALTER TABLE w UPDATE d = 3 WHERE id = 1");
      expect(yield* waiting("w")).toHaveLength(2);
      yield* p.command("DROP TABLE w");
      expect(yield* waiting("t")).toEqual([]);
      yield* p.command("CREATE TABLE t_new AS t");
      yield* p.command("ALTER TABLE t ADD COLUMN a UInt64");
      yield* p.command("CREATE TABLE t_old AS t");
      yield* p.command("SYSTEM STOP MERGES t_old");
      yield* p.command("ALTER TABLE t_old ATTACH PARTITION ALL FROM t");
      yield* p.command(
        "INSERT INTO t_new (id, b, d) SELECT id, b, if(_part IN (SELECT name FROM system.parts_columns WHERE database = currentDatabase() AND table = 't' AND active AND column = 'a'), a, d) FROM t",
      );
      yield* p.command("TRUNCATE TABLE t");
      yield* p.command("SYSTEM START MERGES t");
      yield* p.command("ALTER TABLE t DROP COLUMN a");
      yield* p.command("ALTER TABLE t ATTACH PARTITION ALL FROM t_new");
      expect(yield* sum).toEqual([{ n: 49995001 }]);
      expect(yield* p.rows("SELECT toUInt32(sum(a)) AS n FROM t_old")).toEqual([
        { n: 49995000 },
      ]);
      yield* p.command("DROP TABLE t_new");
      yield* p.command("DROP TABLE t_old");
      yield* p.apply();
      expect(yield* p.rows("SELECT toUInt32(sum(a)) AS n FROM t")).toEqual([
        { n: 0 },
      ]);
      yield* p.clean;
    }),
  );

  it.effect("waits for a dropped projection before it adds one again", () =>
    Effect.gen(function* () {
      const p = yield* project(", " + projection("a"));
      yield* p.addMigration(
        "replace",
        `ALTER TABLE t DROP PROJECTION p;\nALTER TABLE t ADD ${projection("b")}`,
      );
      const state = yield* p.held;
      const { stderr } = yield* p.applied(sync(p.url));
      expect(state.released).toBe(true);
      // This run dropped it and waited, so there is nothing to say.
      expect(stderr).not.toContain("CLEAR PROJECTION");
      expect(yield* p.found).toBe(B);
      yield* p.clean;
    }),
  );

  it.effect("refuses a projection name whose cleanup was stopped", () =>
    Effect.gen(function* () {
      const p = yield* project(", " + projection("a"));
      yield* p.addMigration("drop", "ALTER TABLE t DROP PROJECTION p");
      yield* p.apply();
      yield* p.command(`ALTER TABLE t ADD ${projection("a")}`);
      yield* p.command(
        "ALTER TABLE t MATERIALIZE PROJECTION p SETTINGS mutations_sync=1",
      );
      yield* p.addMigration("add", `ALTER TABLE t ADD ${projection("b")}`);
      yield* p.interrupted(
        "ALTER TABLE t DROP PROJECTION p",
        p.apply(p.url, /still deleting the files of.*was not sent/s),
      );
      yield* p.apply(
        p.url,
        /files of an earlier projection p.*OPTIMIZE TABLE t FINAL.*was not sent/s,
      );
      yield* p.command(REPAIR);
      yield* p.apply();
      yield* p.reload;
      expect(yield* p.found).toBe(B);
      yield* p.clean;
    }),
  );

  for (const repaired of ["at once", "later"] as const)
    it.effect(`repairs a projection that reads old files ${repaired}`, () =>
      Effect.gen(function* () {
        const p = yield* project(", " + projection("a"));
        yield* p.addMigration("drop", "ALTER TABLE t DROP PROJECTION p");
        yield* p.apply();
        yield* p.command(`ALTER TABLE t ADD ${projection("a")}`);
        yield* p.command(
          "ALTER TABLE t MATERIALIZE PROJECTION p SETTINGS mutations_sync=1",
        );
        yield* p.interrupted("ALTER TABLE t DROP PROJECTION p");
        // Now ClickHouse no longer lists the files.
        yield* p.reload;
        yield* p.addMigration("add", `ALTER TABLE t ADD ${projection("b")}`);
        const note =
          /t had a projection p before\..*ALTER TABLE t CLEAR PROJECTION p after this statement.*recovery#old-files-of-a-projection/;
        const { statements } = yield* p.at(p.url)(["migrate", "plan"]);
        expect(statements[0].warning).toMatch(note);
        expect((yield* p.applied()).stderr).toMatch(note);
        expect(yield* p.found).toBe(B);
        const repair = Effect.gen(function* () {
          for (const action of ["CLEAR", "MATERIALIZE"]) {
            yield* p.command(
              `ALTER TABLE t ${action} PROJECTION p SETTINGS mutations_sync=1`,
            );
            expect(yield* p.found).toBe(B);
          }
        });
        if (repaired === "at once") yield* repair;
        yield* p.reload;
        if (repaired === "later") {
          expect(yield* p.found).toBeLessThan(B);
          yield* repair;
          yield* p.reload;
        }
        expect(yield* p.found).toBe(B);
        expect(
          yield* p.rows(
            "SELECT DISTINCT projections FROM system.parts WHERE database=currentDatabase() AND table='t' AND active",
          ),
        ).toEqual([{ projections: ["p"] }]);
        yield* p.clean;
      }),
    );

  it.effect("clears old files in the migration that adds the name again", () =>
    Effect.gen(function* () {
      const p = yield* project(", " + projection("a"));
      yield* p.addMigration("drop", "ALTER TABLE t DROP PROJECTION p");
      yield* p.apply();
      yield* p.command(`ALTER TABLE t ADD ${projection("a")}`);
      yield* p.command(
        "ALTER TABLE t MATERIALIZE PROJECTION p SETTINGS mutations_sync=1",
      );
      yield* p.interrupted("ALTER TABLE t DROP PROJECTION p");
      yield* p.reload;
      yield* p.addMigration(
        "add",
        [
          `ALTER TABLE t ADD ${projection("b")}`,
          "ALTER TABLE t CLEAR PROJECTION p",
          "ALTER TABLE t MATERIALIZE PROJECTION p",
        ].join(";\n"),
      );
      const plan = p.at(p.url)(["migrate", "plan"]);
      const first = yield* plan;
      expect(first.statements[0].warning).not.toContain("before.");
      // Stop between the first two.
      const link = yield* proxy(sync(p.url));
      yield* p.command("SYSTEM STOP MERGES t");
      yield* Effect.forkScoped(
        Effect.andThen(
          p.until(1),
          p.command(
            "KILL MUTATION WHERE database=currentDatabase() AND table='t'",
          ),
        ),
      );
      const stopped = yield* clickbox(
        ["migrate", "apply", "--confirm", first.confirmation, p.migrations],
        link.url,
        p.cwd,
      );
      expect(stopped.stdout + stopped.stderr).toMatch(/did not finish/);
      expect(stopped.stderr).not.toContain("had a projection");
      // The account has alter_sync = 0, which would not wait.
      expect(
        link.sent(/^\s*ALTER TABLE t CLEAR/)[0]!.params.get("alter_sync"),
      ).toBe("1");
      yield* p.command("SYSTEM START MERGES t");
      expect(
        (yield* plan).statements
          .filter((s: { state: string }) => s.state === "pending")
          .map((s: { kind: string }) => s.kind),
      ).toEqual(["clearProjection", "materializeProjection"]);
      yield* p.apply();
      yield* p.reload;
      expect(yield* p.found).toBe(B);
      expect(
        yield* p.rows(
          "SELECT DISTINCT projections FROM system.parts WHERE database=currentDatabase() AND table='t' AND active",
        ),
      ).toEqual([{ projections: ["p"] }]);
      yield* p.clean;
    }),
  );

  it.effect("names old files even if the reply to the ADD is lost", () =>
    Effect.gen(function* () {
      const p = yield* project(", " + projection("a"));
      yield* p.addMigration("drop", "ALTER TABLE t DROP PROJECTION p");
      yield* p.apply();
      yield* p.addMigration("add", `ALTER TABLE t ADD ${projection("b")}`);
      const { confirmation } = yield* p.at(p.url)(["migrate", "plan"]);
      const link = yield* proxy(p.url, {
        rules: [
          { match: /^ALTER TABLE t ADD PROJECTION/, fault: "loseResponse" },
          // Without an answer, the table can have rows.
          {
            match: /^SELECT name FROM system.tables .*total_rows=0/,
            fault: { status: 500 },
          },
        ],
      });
      const { stdout, stderr } = yield* clickbox(
        ["migrate", "apply", "--confirm", confirmation, p.migrations],
        link.url,
        p.cwd,
      );
      expect(stdout + stderr).toMatch(/Unknown outcome/);
      expect(stderr).toMatch(/t had a projection p before/);
      const { attempt } = yield* p.at(p.url)(["migrate", "status"]);
      yield* p.at(p.url)(["migrate", "resolve", attempt]);
      yield* p.clean;
    }),
  );

  it.effect("says nothing about old files of an empty table", () =>
    Effect.gen(function* () {
      const p = yield* project(", " + projection("b"));
      yield* p.addMigration("drop", "ALTER TABLE t DROP PROJECTION p");
      yield* p.apply();
      yield* p.command("TRUNCATE TABLE t");
      yield* p.addMigration("add", `ALTER TABLE t ADD ${projection("b")}`);
      const { statements } = yield* p.at(p.url)(["migrate", "plan"]);
      expect(statements[0].warning).not.toContain("CLEAR PROJECTION");
      expect((yield* p.applied()).stderr).not.toContain("CLEAR PROJECTION");
    }),
  );

  it.effect("push and restore name a projection that was dropped before", () =>
    Effect.gen(function* () {
      const p = yield* project(", " + projection("b"));
      yield* p.fs.remove(p.dir + "/schema/events.sql");
      yield* p.addMigration("drop", "ALTER TABLE t DROP PROJECTION p");
      yield* p.apply();
      yield* p.file("schema/t.sql", table(", " + projection("b")));
      const { risks } = yield* p.at(p.url)(["schema", "push"]);
      expect(risks.join()).toMatch(/t had a projection p before/);
    }),
  );

  // The guide names both of these, because nothing before ATTACH shows them.
  it.effect("an attached partition brings old files, which CLEAR removes", () =>
    Effect.gen(function* () {
      const p = yield* emptyProject;
      yield* p.command(
        `CREATE TABLE t (id UInt64, a UInt64, b UInt64, ${index("a")}, ${projection("a")}) ENGINE=MergeTree ORDER BY id PARTITION BY id % 2 SETTINGS index_granularity=100`,
      );
      yield* p.command(
        "INSERT INTO t SELECT number, number, number % 7 FROM numbers(10000)",
      );
      for (const change of [
        "DETACH PARTITION 0",
        "DROP INDEX x",
        "DROP PROJECTION p",
        `ADD ${index("b")}`,
        `ADD ${projection("b")}`,
        "ATTACH PARTITION 0",
      ])
        yield* p.command("ALTER TABLE t " + change);
      const found = (setting: string) =>
        Effect.map(
          p.rows(
            `SELECT toUInt32(count()) AS n FROM t WHERE b = 5 SETTINGS ${setting} = 0`,
          ),
          (rows) => (rows as { n: number }[])[0]!.n,
        );
      const others = ["optimize_use_projections", "use_skip_indexes"];
      for (const other of others) expect(yield* found(other)).toBeLessThan(B);
      for (const change of [
        "CLEAR INDEX x",
        "MATERIALIZE INDEX x",
        "CLEAR PROJECTION p",
        "MATERIALIZE PROJECTION p",
      ])
        yield* p.command(`ALTER TABLE t ${change} SETTINGS mutations_sync=1`);
      for (const other of others) expect(yield* found(other)).toBe(B);
    }),
  );

  // A wrong size would refuse every ADD INDEX.
  it.effect("finds no old files in a table that never had any", () =>
    Effect.gen(function* () {
      const p = yield* emptyProject;
      yield* p.fs.remove(p.dir + "/schema/events.sql");
      const types = [
        "minmax",
        "set(100)",
        "bloom_filter",
        "tokenbf_v1(256, 2, 0)",
        "ngrambf_v1(3, 256, 2, 0)",
        "text(tokenizer = splitByNonAlpha)",
      ];
      const names = ["compact", "wide"];
      yield* p.addMigration(
        "create",
        names
          .map(
            (name) =>
              `CREATE TABLE ${name} (id UInt64, n UInt64, s String, ${types.map((type, i) => `INDEX i${i} s TYPE ${type}`).join(", ")}, INDEX m n TYPE minmax, PROJECTION q (SELECT n, count() GROUP BY n)) ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=100, add_minmax_index_for_numeric_columns=1, lightweight_mutation_projection_mode='rebuild'${name === "wide" ? ", min_bytes_for_wide_part=0" : ", min_bytes_for_wide_part=1000000000, min_rows_for_wide_part=1000000000"}`,
          )
          .join(";\n"),
      );
      yield* p.exec(["migrate", "apply"]);
      for (const name of names) {
        const insert = `INSERT INTO ${name} SELECT number, number, toString(number) FROM numbers(1000)`;
        yield* p.command(insert);
        yield* p.command(`DELETE FROM ${name} WHERE id = 1`);
        yield* p.command(insert);
      }
      yield* p.addMigration(
        "add",
        names
          .flatMap((name) => [
            `ALTER TABLE ${name} ADD INDEX late s TYPE bloom_filter`,
            `ALTER TABLE ${name} ADD PROJECTION late (SELECT s ORDER BY s)`,
          ])
          .join(";\n"),
      );
      yield* p.exec(["migrate", "apply"]);
      for (const name of names) {
        yield* p.command(
          `ALTER TABLE ${name} MATERIALIZE INDEX late SETTINGS mutations_sync=1`,
        );
        yield* p.command(`OPTIMIZE TABLE ${name} FINAL`);
      }
      yield* p.addMigration(
        "more",
        names
          .map((name) => `ALTER TABLE ${name} ADD INDEX more s TYPE minmax`)
          .join(";\n"),
      );
      yield* p.exec(["migrate", "apply"]);
    }),
  );

  it.effect.runIf(createUsers)(
    "names the grants that the check needs, and only when it needs them",
    () =>
      Effect.gen(function* () {
        const p = yield* project(", c UInt64");
        const url = yield* account(p);
        yield* p.addMigration(
          "change",
          "ALTER TABLE t DROP COLUMN c;\nALTER TABLE t ADD COLUMN e UInt64",
        );
        const { confirmation } = yield* p.at(p.url)(["migrate", "plan"]);
        const { exitCode, stderr } = yield* clickbox(
          ["migrate", "apply", "--confirm", confirmation, p.migrations],
          url,
          p.cwd,
        );
        expect(exitCode).toBeFalsy();
        expect(stderr).toMatch(
          /Could not check whether t has files of an earlier column e.*Grant SELECT on system\.mutations/,
        );
        yield* p.addMigration("again", "ALTER TABLE t ADD COLUMN c UInt64");
        yield* p.apply(
          url,
          /Grant SELECT on system\.mutations and on system\.parts_columns/,
        );
        // Without rows there are no files.
        yield* p.command("TRUNCATE TABLE t");
        yield* p.apply(url);
        yield* p.clean;
      }),
  );

  it.effect.runIf(createUsers)(
    "sends nothing if the account cannot wait for the cleanup",
    () =>
      Effect.gen(function* () {
        const p = yield* project(", c UInt64");
        const url = yield* account(p, "alter_sync = 0 CONST");
        const link = yield* proxy(url);
        yield* p.addMigration("drop", "ALTER TABLE t DROP COLUMN c");
        yield* p.apply(
          link.url,
          /alter_sync = 0.*SETTING_CONSTRAINT_VIOLATION.*was not sent/s,
        );
        expect(link.sent(/^ALTER/)).toHaveLength(0);
        expect(yield* p.at(p.url)(["migrate", "status"])).not.toHaveProperty(
          "blocked",
        );
        yield* p.apply();
        yield* p.clean;
      }),
  );

  it.effect("sends no setting if the account or the statement waits", () =>
    Effect.gen(function* () {
      const p = yield* project(", c UInt64, e UInt64");
      yield* p.addMigration("drop", "ALTER TABLE t DROP COLUMN c");
      const link = yield* proxy(p.url);
      yield* p.apply(link.url);
      yield* p.addMigration(
        "own",
        "ALTER TABLE t DROP COLUMN e SETTINGS alter_sync = 2",
      );
      yield* p.apply(sync(link.url));
      const sent = link.sent(/^ALTER/);
      expect(sent.map((r) => r.params.get("alter_sync"))).toEqual([null, "0"]);
      yield* p.clean;
    }),
  );
});
