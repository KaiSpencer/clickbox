import { Database, DatabaseError } from "@clickbox/core";
import { expect, it } from "@effect/vitest";
import { Console, Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { JournalName } from "./journal.ts";
import { adviseReplicas, checkReplicas } from "./replicas.ts";

const denied = Symbol();
type Answer = readonly object[] | typeof denied;
const target = { name: "app", engine: "Replicated", target: 1 };
const journal = { name: "ops", engine: "Replicated", target: 0 };
const local = { ...target, engine: "Atomic" };
const selfHosted = { shared: 0, local: 1, version: "26.8.1.1" };
const server = {
  databases: [target] as Answer,
  engines: [selfHosted] as Answer,
  clusters: [{ n: 2 }] as Answer,
  replicas: [{ n: 2 }] as Answer,
  journal: [] as Answer,
  exists: [{ result: 0 }] as Answer,
};
type Answers = Partial<typeof server> & {
  // The databases from the second listing on, if they changed.
  readonly later?: Answer;
  // Replicas by database, instead of the same number for each.
  readonly by?: Readonly<Record<string, number>>;
};
const connect = (answers: Answers) => {
  const all = { ...server, ...answers };
  let listings = 0;
  const unused = () => Effect.die("Unexpected write");
  return Layer.merge(
    Layer.succeed(JournalName)("ops.migrations"),
    Layer.succeed(Database)({
      rows: (sql: string, bindings?: Record<string, string | null>) => {
        const by = answers.by?.[bindings?.name ?? ""];
        if (by) return Effect.succeed([{ n: by }]);
        const answer = sql.startsWith("EXISTS")
          ? all.exists
          : sql.includes("system.databases")
            ? listings++ && all.later
              ? all.later
              : all.databases
            : sql.includes("system.table_engines")
              ? all.engines
              : sql.includes("system.clusters")
                ? all.clusters
                : sql.includes("system.database_replicas")
                  ? all.replicas
                  : all.journal;
        return answer === denied
          ? Effect.fail(
              new DatabaseError({
                operation: "query",
                reason: "ACCESS_DENIED",
                cause: new Error("denied"),
              }),
            )
          : Effect.succeed([...answer]);
      },
      command: unused,
      append: unused,
    }),
  );
};
// The refusal, the warning or neither.
const outcome = (
  answers: Answers,
  run: typeof checkReplicas | typeof adviseReplicas = checkReplicas,
  jobs = false,
) =>
  Effect.gen(function* () {
    const lines: string[] = [];
    const console = yield* Console.Console;
    const result = yield* Effect.result(
      run({ project: true, jobs }).pipe(
        Effect.provide(connect(answers)),
        Effect.provideService(Console.Console, {
          ...console,
          error: (line: string) => void lines.push(line),
        }),
      ),
    );
    return result._tag === "Failure"
      ? "refused " + result.failure.message
      : lines.length
        ? "warned " + lines.join()
        : "silent";
  });

it.effect.each<readonly [string, RegExp, Answers]>([
  ["a database that is not replicated", /^silent/, { databases: [local] }],
  [
    "a hidden target",
    /^refused .*cannot see the engine of the target database/,
    { databases: [] },
  ],
  [
    "a hidden target on Cloud",
    /^silent/,
    { databases: [], engines: [{ ...selfHosted, shared: 8 }] },
  ],
  [
    "a hidden journal database",
    /^refused .*cannot see the engine of ops/,
    { databases: [local], exists: [{ result: 1 }] },
  ],
  ["two replicas", /^refused .*2 replicas/, {}],
  [
    "one replica",
    /^warned .*one replica/,
    { clusters: [{ n: 1 }], replicas: [{ n: 1 }] },
  ],
  ["replicas that one table misses", /^refused/, { clusters: [{ n: 1 }] }],
  ["a hidden system.clusters", /^refused .*2 replicas/, { clusters: denied }],
  [
    "no readable count",
    /^refused .*Grant SELECT on system\.database_replicas/,
    { clusters: denied, replicas: denied },
  ],
  [
    "one visible row of system.clusters",
    /^refused .*could not count/,
    { clusters: [{ n: 1 }], replicas: denied },
  ],
  [
    "a hidden target and a split journal",
    /^refused ops: .*2 replicas/,
    { databases: [journal] },
  ],
  [
    "no connection to Keeper",
    /^refused .*could not count/,
    { clusters: [{ n: 0 }], replicas: [{ n: 0 }] },
  ],
  ["Cloud engines", /^silent/, { engines: [{ ...selfHosted, shared: 8 }] }],
  [
    "a Cloud version",
    /^silent/,
    { engines: [{ ...selfHosted, version: "26.8.1.1-cloud" }] },
  ],
  ["an unidentified server", /^warned .*Cloud/, { engines: denied }],
  [
    "an unidentified server without a count",
    /^warned .*could not count/,
    { engines: [], clusters: denied, replicas: denied },
  ],
  [
    "a hidden system.databases",
    /^refused .*Check the grants and row policies on system\.databases/,
    { databases: denied },
  ],
  [
    "a hidden system.databases on Cloud",
    /^silent/,
    { databases: denied, engines: [{ ...selfHosted, shared: 8 }] },
  ],
  [
    "a hidden system.databases on an unidentified server",
    /^warned .*Cloud/,
    { databases: denied, engines: denied },
  ],
  [
    "a journal whose engine is hidden",
    /^refused ops/,
    { databases: [local, journal], journal: denied },
  ],
  [
    "only the journal replicated",
    /^refused ops: .*ops\.migrations/,
    { databases: [local, journal] },
  ],
  [
    "only the journal, with a Replicated table",
    /^warned .*always connect to the same server/,
    { databases: [local, journal], journal: [{ name: "ops.migrations" }] },
  ],
  [
    "only the journal, with one replica",
    /^warned .*ops: .*one replica/,
    { databases: [local, journal], clusters: [{ n: 1 }], replicas: [{ n: 1 }] },
  ],
])("%s", ([, expected, answers]) =>
  Effect.gen(function* () {
    expect(yield* outcome(answers)).toMatch(expected);
  }),
);

it.effect("a command that only reads warns and is never refused", () =>
  Effect.gen(function* () {
    expect(yield* outcome({}, adviseReplicas)).toMatch(
      /^warned .*2 replicas.*are refused/,
    );
  }),
);

it.effect(
  "a journal database that another run just created is not hidden",
  () =>
    Effect.gen(function* () {
      const race = { databases: [local], exists: [{ result: 1 }] };
      const created = { ...journal, engine: "Atomic" };
      expect(yield* outcome({ ...race, later: [local, created] })).toBe(
        "silent",
      );
      // Its engine still counts.
      expect(yield* outcome({ ...race, later: [local, journal] })).toMatch(
        /^refused ops: .*2 replicas/,
      );
      // The second listing must still show the target.
      expect(
        yield* outcome({ ...race, databases: [target], later: [created] }),
      ).toMatch(/^refused .*cannot see the engine of the target database/);
      // A second look does not show one that a row policy hides.
      expect(yield* outcome({ ...race, later: [local] })).toMatch(
        /^refused .*cannot see the engine of ops/,
      );
    }),
);

it.effect("a journal with more replicas than the target is refused", () =>
  Effect.gen(function* () {
    const databases = [target, journal];
    expect(yield* outcome({ databases, by: { app: 1, ops: 2 } })).toMatch(
      /^refused ops: .*2 replicas/,
    );
    expect(yield* outcome({ databases, by: { app: 2, ops: 1 } })).toMatch(
      /^refused app: .*2 replicas/,
    );
  }),
);

it.effect("a warning about the journal does not hide a refusal", () =>
  Effect.gen(function* () {
    expect(
      yield* outcome({
        databases: [journal, target],
        journal: [{ name: "ops.migrations" }],
        clusters: denied,
        replicas: denied,
      }),
    ).toMatch(/^refused app: .*could not count/);
  }),
);

it.effect("a known split is reported before a single replica", () =>
  Effect.gen(function* () {
    expect(
      yield* outcome({
        databases: [target, journal],
        engines: denied,
        by: { app: 1, ops: 2 },
      }),
    ).toMatch(/^warned .*ops: .*2 replicas/);
  }),
);

it.effect("a Replicated migration journal does not cover the backfills", () =>
  Effect.gen(function* () {
    const answers = {
      databases: [local, journal],
      journal: [{ name: "ops.migrations" }],
    };
    expect(yield* outcome(answers, checkReplicas, true)).toMatch(
      /^refused ops: .*in ops\.migrations_backfills\./,
    );
    expect(
      yield* outcome(
        {
          ...answers,
          journal: [
            { name: "ops.migrations" },
            { name: "ops.migrations_backfills" },
          ],
        },
        checkReplicas,
        true,
      ),
    ).toMatch(/^warned .*always connect to the same server/);
  }),
);

it.effect("a command that only reads says when the check failed", () =>
  Effect.gen(function* () {
    expect(yield* outcome({ databases: [{}] }, adviseReplicas)).toMatch(
      /^warned .*Could not check whether the database is replicated/,
    );
  }),
);

it.effect("a command that only reads does not wait for a slow check", () =>
  Effect.gen(function* () {
    const lines: string[] = [];
    const console = yield* Console.Console;
    const stalled = () => Effect.never;
    const fiber = yield* Effect.forkChild(
      adviseReplicas({ project: true }).pipe(
        Effect.provideService(Database, {
          rows: stalled,
          command: stalled,
          append: stalled,
        }),
        Effect.provideService(Console.Console, {
          ...console,
          error: (line: string) => void lines.push(line),
        }),
      ),
    );
    yield* TestClock.adjust("3 seconds");
    yield* Fiber.join(fiber);
    expect(lines.join()).toMatch(/Could not check/);
  }),
);
