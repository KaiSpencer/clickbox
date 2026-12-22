import { Database, DatabaseError } from "@clickbox/core";
import { expect, it } from "@effect/vitest";
import { Console, Effect, Layer } from "effect";
import { JournalName } from "./journal.ts";
import { adviseReplicas, checkReplicas } from "./replicas.ts";

const denied = Symbol();
type Answer = readonly object[] | typeof denied;
const target = { name: "app", target: 1 };
const journal = { name: "ops", target: 0 };
const selfHosted = { shared: 0, local: 1, version: "26.8.1.1" };
const server = {
  databases: [target] as Answer,
  engines: [selfHosted] as Answer,
  clusters: [{ n: 2 }] as Answer,
  replicas: [{ n: 2 }] as Answer,
  journal: [] as Answer,
};
type Answers = Partial<typeof server> & {
  // Replicas by database, instead of the same number for each.
  readonly by?: Readonly<Record<string, number>>;
};
const connect = (answers: Answers) => {
  const all = { ...server, ...answers };
  const unused = () => Effect.die("Unexpected write");
  return Layer.merge(
    Layer.succeed(JournalName)("ops.migrations"),
    Layer.succeed(Database)({
      rows: (sql: string, bindings?: Record<string, string>) => {
        const by = answers.by?.[bindings?.name ?? ""];
        if (by) return Effect.succeed([{ n: by }]);
        const answer = sql.includes("system.databases")
          ? all.databases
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
  ["a database that is not replicated", /^silent/, { databases: [] }],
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
    /^refused .*Grant SELECT on system\.clusters/,
    { clusters: denied, replicas: denied },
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
    /^refused .*Grant SELECT on system\.databases/,
    { databases: denied },
  ],
  [
    "only the journal replicated",
    /^refused ops: .*ops\.migrations/,
    { databases: [journal] },
  ],
  [
    "only the journal, with a Replicated table",
    /^silent/,
    { databases: [journal], journal: [{ name: "ops.migrations" }] },
  ],
  [
    "only the journal, with one replica",
    /^warned .*ops: .*one replica/,
    { databases: [journal], clusters: [{ n: 1 }], replicas: [{ n: 1 }] },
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

it.effect("a Replicated migration journal does not cover the backfills", () =>
  Effect.gen(function* () {
    const answers = {
      databases: [journal],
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
    ).toBe("silent");
  }),
);

it.effect("a command that only reads says when the check failed", () =>
  Effect.gen(function* () {
    expect(yield* outcome({ databases: denied }, adviseReplicas)).toMatch(
      /^warned .*Could not check whether the database is replicated/,
    );
  }),
);
