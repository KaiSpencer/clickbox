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
const connect = (answers: Partial<typeof server>) => {
  const all = { ...server, ...answers };
  const unused = () => Effect.die("Unexpected write");
  return Layer.merge(
    Layer.succeed(JournalName)("ops.migrations"),
    Layer.succeed(Database)({
      rows: (sql: string) => {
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
  answers: Partial<typeof server>,
  run: typeof checkReplicas | typeof adviseReplicas = checkReplicas,
) =>
  Effect.gen(function* () {
    const lines: string[] = [];
    const console = yield* Console.Console;
    const result = yield* Effect.result(
      run(true).pipe(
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

it.effect.each<readonly [string, RegExp, Partial<typeof server>]>([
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
    /^warned .*ops\.migrations/,
    { databases: [journal] },
  ],
  [
    "only the journal, with a Replicated table",
    /^silent/,
    { databases: [journal], journal: [{ 1: 1 }] },
  ],
  [
    "only the journal, with one replica",
    /^silent/,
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
