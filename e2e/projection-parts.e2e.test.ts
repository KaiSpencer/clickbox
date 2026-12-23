import { Effect, Layer } from "effect";
import { expect } from "@effect/vitest";
import { clickboxJson } from "./fixtures.ts";
import { start } from "./hold.ts";
import { proxy, type Rule } from "./proxy.ts";
import { emptyProject, serverTests } from "./server.ts";

const T =
  "CREATE TABLE t (id UInt32, n UInt32, s String) ENGINE = MergeTree ORDER BY id";
const ADD = "ALTER TABLE t ADD PROJECTION p (SELECT n, count() GROUP BY n)";
const BUILD = "ALTER TABLE t MATERIALIZE PROJECTION p";
const CLEAR = "ALTER TABLE t CLEAR PROJECTION p";
const KILL =
  "KILL MUTATION WHERE database = currentDatabase() AND table = 't' FORMAT Null";

// A table with 1000 rows from before its projection.
const project = Effect.fnUntraced(function* (add = ADD) {
  const p = yield* emptyProject;
  yield* p.fs.remove(p.dir + "/schema/events.sql");
  const run = (args: string[], failure?: RegExp, url = p.url) =>
    clickboxJson(
      [...args, p.migrations],
      url,
      failure,
      p.cwd,
    ) as Effect.Effect<any>;
  // Apply what is pending through these faults, and give all that it printed.
  const apply = (rules: Rule[] = [], idleMs?: number) =>
    Effect.gen(function* () {
      const { confirmation } = yield* run(["migrate", "plan"]);
      const { url } = yield* proxy(p.url, { rules, idleMs });
      // In a process of its own, because commands in this one never overlap.
      const text = yield* Effect.promise(() =>
        start(p, url, [
          "migrate",
          "apply",
          ...(confirmation ? ["--confirm", confirmation] : []),
        ]),
      );
      const { pending, blocked } = yield* run(["migrate", "status"]);
      return { ok: !pending && !blocked, text };
    });
  yield* p.addMigration("create", T);
  yield* apply();
  yield* p.command(
    "INSERT INTO t SELECT number, number % 10, 'x' FROM numbers(1000)",
  );
  yield* p.addMigration("add", add);
  expect((yield* apply()).ok).toBe(true);
  const open = Effect.map(
    p.rows(
      "SELECT 1 FROM system.mutations WHERE database = currentDatabase() AND NOT is_done",
    ),
    (rows) => rows.length,
  );
  const status = run(["migrate", "status"]);
  return {
    ...p,
    run,
    apply,
    status,
    until: (n: number) =>
      Effect.gen(function* () {
        while ((yield* open) !== n) yield* Effect.sleep("50 millis");
      }),
    stop: p.command("SYSTEM STOP MERGES t"),
    start: p.command("SYSTEM START MERGES t"),
    resolve: (failure?: RegExp) =>
      Effect.flatMap(status, ({ attempt }) =>
        run(["migrate", "resolve", attempt], failure),
      ),
    // How often a statement reached the server.
    sent: (action: string) =>
      Effect.gen(function* () {
        yield* p.command("SYSTEM FLUSH LOGS query_log");
        const rows = yield* p.rows(
          `SELECT toUInt32(count()) AS n FROM system.query_log WHERE type != 'QueryStart' AND current_database = currentDatabase() AND query LIKE 'ALTER TABLE t ${action} PROJECTION%'`,
        );
        return (rows as { n: number }[])[0]!.n;
      }),
    covered: Effect.map(
      p.rows(
        "SELECT toUInt32(countIf(has(projections, 'p'))) AS n FROM system.parts WHERE database = currentDatabase() AND table = 't' AND active",
      ),
      (rows) => (rows as { n: number }[])[0]!.n > 0,
    ),
  };
});

serverTests("Projections of stored rows", (suite) => {
  // Each case has its own database, journal and proxy, and most of them wait.
  suite.layer(Layer.empty, { concurrent: true })("in migrations", (it) => {
    it.effect("builds and clears one, and says what that takes", () =>
      Effect.gen(function* () {
        const p = yield* project();
        yield* p.addMigration("build", BUILD);
        const plan = yield* p.run(["migrate", "plan"]);
        expect(plan.confirmation).toBeTruthy();
        expect(plan.statements[0].warning).toMatch(
          /free disk space.*reads about 1,000 rows, up to [\d.]+ KiB compressed/,
        );
        expect((yield* p.apply()).ok).toBe(true);
        expect(yield* p.covered).toBe(true);
        expect((yield* p.run(["schema", "diff"])).changes).toEqual([]);

        yield* p.addMigration("again", BUILD);
        const again = yield* p.run(["migrate", "plan"]);
        expect(again.statements[0].warning).toMatch(/nothing to build yet/);
        expect((yield* p.apply()).ok).toBe(true);

        yield* p.addMigration("clear", CLEAR);
        expect((yield* p.run(["migrate", "plan"])).confirmation).toBeFalsy();
        expect((yield* p.apply()).ok).toBe(true);
        expect(yield* p.covered).toBe(false);
        expect((yield* p.run(["schema", "diff"])).changes).toEqual([]);
      }),
    );

    for (const [action, sql] of [
      ["MATERIALIZE", BUILD],
      ["CLEAR", CLEAR],
    ] as const) {
      it.effect(`${action} goes on after a lost connection`, () =>
        Effect.gen(function* () {
          const p = yield* project();
          yield* p.addMigration("parts", sql);
          yield* p.stop;
          yield* Effect.forkScoped(
            Effect.gen(function* () {
              yield* p.until(1);
              yield* Effect.sleep("6 seconds");
              yield* p.start;
            }),
          );
          const { ok, text } = yield* p.apply([], 2000);
          expect(text).toMatch(/Waiting for the server to finish it/);
          expect(ok).toBe(true);
          expect(yield* p.sent(action)).toBe(1);
          expect(yield* p.status).toMatchObject({ pending: 0 });
        }),
      );

      it.effect(`resolves ${action} once it has finished`, () =>
        Effect.gen(function* () {
          const p = yield* project();
          yield* p.addMigration("parts", sql);
          yield* p.stop;
          // The command cannot watch the server, so it gives up.
          const { ok, text } = yield* p.apply(
            [
              {
                match: /FROM system.mutations WHERE .*NOT is_done OR/s,
                fault: { status: 500 },
              },
            ],
            2000,
          );
          expect(ok).toBe(false);
          expect(text).toMatch(/Unknown outcome/);
          yield* p.resolve(/still working on this statement/);
          yield* p.start;
          yield* p.until(0);
          expect(yield* p.resolve()).not.toHaveProperty("rejected");
          expect(yield* p.status).toMatchObject({ pending: 0 });
          expect(yield* p.sent(action)).toBe(1);
        }),
      );

      it.effect(`a killed ${action} stays pending`, () =>
        Effect.gen(function* () {
          const p = yield* project();
          yield* p.addMigration("parts", sql);
          yield* p.stop;
          yield* Effect.forkScoped(Effect.andThen(p.until(1), p.command(KILL)));
          const { ok, text } = yield* p.apply();
          expect(ok).toBe(false);
          expect(text).toMatch(
            /did not finish this statement \(UNFINISHED\).*was killed/s,
          );
          expect((yield* p.status).blocked).toBeFalsy();
          const { statements } = yield* p.run(["migrate", "plan"]);
          expect(statements.at(-1)).toMatchObject({ state: "pending" });
          yield* p.start;
          expect((yield* p.apply()).ok).toBe(true);
          expect(yield* p.covered).toBe(action === "MATERIALIZE");
        }),
      );

      it.effect(`resolves a killed ${action} as not done`, () =>
        Effect.gen(function* () {
          const p = yield* project();
          yield* p.addMigration("parts", sql);
          yield* p.stop;
          yield* p.apply(
            [
              {
                match: /FROM system.mutations WHERE .*NOT is_done OR/s,
                fault: { status: 500 },
              },
            ],
            2000,
          );
          yield* p.command(KILL);
          yield* p.start;
          yield* p.command("SYSTEM FLUSH LOGS query_log");
          expect(yield* p.resolve()).toMatchObject({ rejected: true });
          expect(yield* p.status).toMatchObject({ pending: 1 });
          expect((yield* p.apply()).ok).toBe(true);
        }),
      );

      it.effect(`never sends ${action} again if it got lost`, () =>
        Effect.gen(function* () {
          const p = yield* project();
          yield* p.addMigration("parts", sql);
          const { ok, text } = yield* p.apply([
            { match: new RegExp(`^ALTER TABLE t ${action}`), fault: "close" },
          ]);
          expect(ok).toBe(false);
          expect(text).toMatch(/Unknown outcome/);
          yield* p.run(["migrate", "apply"], /Unknown outcome/);
          expect(yield* p.sent(action)).toBe(0);
          yield* p.resolve(/no record of this statement.*safe to run twice/s);
          yield* p.command(
            `${sql} SETTINGS ${action === "CLEAR" ? "alter_sync" : "mutations_sync"} = 1`,
          );
          yield* p.resolve();
          expect(yield* p.status).toMatchObject({ pending: 0 });
        }),
      );
    }

    it.effect("a mutation that fails is not done until somebody stops it", () =>
      Effect.gen(function* () {
        const p = yield* project(
          "ALTER TABLE t ADD PROJECTION p (SELECT id, toUInt8(s) AS v ORDER BY v)",
        );
        yield* p.addMigration("build", BUILD);
        const { ok, text } = yield* p.apply();
        expect(ok).toBe(false);
        expect(text).toMatch(
          /keeps trying.*KILL MUTATION WHERE.*mutation_id = /s,
        );
        expect(text).toMatch(/Unknown outcome/);
        yield* p.resolve(/keeps trying/);
        yield* p.command(
          /KILL MUTATION WHERE .*? AND command = '.*?'/.exec(text)![0] +
            " FORMAT Null",
        );
        yield* p.command("SYSTEM FLUSH LOGS query_log");
        expect(yield* p.resolve()).toMatchObject({ rejected: true });
        expect(yield* p.status).toMatchObject({ pending: 1 });
      }),
    );

    it.effect("does not suggest to kill an update that comes first", () =>
      Effect.gen(function* () {
        const p = yield* project();
        yield* p.command(
          "ALTER TABLE t UPDATE n = toUInt32(s) WHERE 1 SETTINGS mutations_sync = 0",
        );
        yield* p.addMigration("build", BUILD);
        const { ok, text } = yield* p.apply();
        expect(ok).toBe(false);
        expect(text).toMatch(
          /waits for an earlier mutation of t, .*which fails/,
        );
        expect(text).not.toMatch(/KILL MUTATION/);
        yield* p.resolve(/waits for an earlier mutation/);
      }),
    );

    it.effect("tells the size of the columns that it reads", () =>
      Effect.gen(function* () {
        const p = yield* emptyProject;
        yield* p.fs.remove(p.dir + "/schema/events.sql");
        yield* p.addMigration(
          "create",
          T + " SETTINGS min_bytes_for_wide_part = 100000",
        );
        yield* p.exec(["migrate", "apply"]);
        yield* p.command(
          "INSERT INTO t SELECT number, 1, randomPrintableASCII(1000) FROM numbers(1000)",
        );
        yield* p.addMigration(
          "column",
          "ALTER TABLE t ADD COLUMN c String DEFAULT s",
        );
        yield* p.exec(["migrate", "apply"]);
        yield* p.addMigration(
          "parts",
          [
            ADD,
            BUILD,
            "ALTER TABLE t ADD PROJECTION q (SELECT * ORDER BY s)",
            BUILD.replace("N p", "N q"),
            // No row stores this column, so it comes from another one.
            "ALTER TABLE t ADD PROJECTION r (SELECT c ORDER BY c)",
            BUILD.replace("N p", "N r"),
          ].join(";\n"),
        );
        const { statements } = yield* p.exec(["migrate", "plan"]);
        const read = [1, 3, 5].map(
          (i) =>
            /about 1,000 rows, (.*?) compressed/.exec(
              statements[i].warning,
            )![1]!,
        );
        expect(read[0]).toMatch(/ B$/);
        expect(read[1]).toMatch(/^[\d.]+ KiB$/);
        expect(read[2]).toBe("up to " + read[1]);
        // ClickHouse does not tell the size of a column in a small part.
        yield* p.command("SYSTEM STOP MERGES t");
        yield* p.command("INSERT INTO t (id, n, s) VALUES (1, 1, 'x')");
        const mixed = yield* p.exec(["migrate", "plan"]);
        expect(mixed.statements[1].warning).toMatch(
          /about 1,001 rows, up to [\d.]+ B compressed/,
        );
      }),
    );

    it.effect("runs on a new target, and reverts to no projection", () =>
      Effect.gen(function* () {
        const p = yield* emptyProject;
        yield* p.fs.remove(p.dir + "/schema/events.sql");
        yield* p.addMigration("create", T);
        yield* p.addMigration("parts", [ADD, CLEAR, BUILD].join(";\n"));
        const { confirmation } = yield* p.exec(["migrate", "plan"]);
        yield* p.exec(["migrate", "apply", "--confirm", confirmation]);
        expect(yield* p.exec(["migrate", "status"])).toMatchObject({
          pending: 0,
        });
        const [name] = (yield* p.fs.readDirectory(p.migrations)).filter((d) =>
          d.endsWith("parts"),
        );
        const reverted = yield* p.exec([
          "migrate",
          "revert",
          name!,
          "--preview",
        ]);
        expect(reverted.sql).toEqual(["ALTER TABLE t DROP PROJECTION p;"]);
      }),
    );
  });
});
