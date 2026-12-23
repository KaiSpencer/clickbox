import { Database, DatabaseError } from "@clickbox/core";
import { expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import {
  createAbsent,
  createRejected,
  exchangeAbsent,
  exchangeRejected,
  serverException,
  settingRefused,
} from "./attempt.ts";

const failure = (code?: string, type?: string) =>
  new DatabaseError({
    operation: "command",
    reason: type,
    cause: Object.assign(new Error("failed"), code ? { code } : {}),
  });

it("tells a server exception from a lost connection", () => {
  expect(serverException(failure("44", "ILLEGAL_COLUMN"))).toBe(true);
  expect(serverException(failure("ECONNRESET"))).toBe(false);
  // A gateway answers without a ClickHouse code.
  expect(serverException(failure())).toBe(false);
});

it.each<readonly [string, string, string, boolean]>([
  ["modifySetting", "115", "Unknown setting 'a': for storage MergeTree", true],
  ["modifySetting", "472", "Setting 'a' is readonly for storage 'x'", true],
  ["modifySetting", "115", "There was an error on [h:9000]: Code: 115", false],
  ["modifySetting", "ECONNRESET", "Unknown setting 'a'", false],
  ["modifyTTL", "115", "Unknown setting 'a'", false],
])("a refused setting in %s with %s %s: %s", (kind, code, message, proven) => {
  const cause = Object.assign(new Error(message), { code });
  const error = new DatabaseError({ operation: "command", cause });
  expect(settingRefused([kind], error)).toBe(proven);
});

const denied = Symbol();
type Answers = {
  readonly grant?: 0 | 1 | typeof denied;
  readonly state?: object | typeof denied;
  readonly log?: readonly object[] | typeof denied;
};
const absent = { engine: "Atomic", present: 0, active: 0 };
const rejected = { type: "ExceptionBeforeStart", matches: 1 };
const server = ({ grant = 1, state = absent, log = [rejected] }: Answers) => {
  const answer = <A>(value: A | typeof denied) =>
    value === denied
      ? Effect.fail(failure("497", "ACCESS_DENIED"))
      : Effect.succeed(value as A);
  const unused = () => Effect.die("Unexpected write");
  return Layer.succeed(Database)({
    rows: (sql: string) =>
      sql.startsWith("CHECK GRANT")
        ? Effect.map(answer(grant), (result) => [{ result }])
        : sql.includes("system.query_log")
          ? Effect.map(answer(log), (rows) => [...rows])
          : Effect.map(answer(state), (row) => [row]),
    command: unused,
    append: unused,
  });
};

it.effect.each<readonly [string, boolean, Answers]>([
  ["nothing exists", true, {}],
  [
    "the database has no table UUIDs",
    true,
    { state: { ...absent, engine: "Ordinary" } },
  ],
  // Also covers IF NOT EXISTS over a table that was already there.
  ["the object exists", false, { state: { ...absent, present: 1 } }],
  ["the query still runs", false, { state: { ...absent, active: 1 } }],
  ["tables can be hidden from the account", false, { grant: 0 }],
  ["the grant check fails", false, { grant: denied }],
  ["system tables are not readable", false, { state: denied }],
  ["DDL is replicated", false, { state: { ...absent, engine: "Replicated" } }],
  [
    "Cloud replicas share DDL",
    false,
    { state: { ...absent, engine: "Shared" } },
  ],
])("a CREATE exception when %s proves absence: %s", ([, proven, answers]) =>
  Effect.gen(function* () {
    expect(yield* createAbsent("a", "t")).toBe(proven);
    expect(yield* createRejected("a", "t", "CREATE")).toBe(proven);
  }).pipe(Effect.provide(server(answers))),
);

const unswapped = { engine: "Atomic", active: 0, a: "1", b: "2" };
it.effect.each<readonly [string, boolean, Answers["state"]]>([
  ["both tables keep their UUIDs", true, unswapped],
  ["the tables are swapped", false, { ...unswapped, a: "2", b: "1" }],
  ["the first table is another one", false, { ...unswapped, a: "3" }],
  ["the second table is another one", false, { ...unswapped, b: "3" }],
  ["the query still runs", false, { ...unswapped, active: 1 }],
  ["DDL is replicated", false, { ...unswapped, engine: "Replicated" }],
  ["Cloud replicas share DDL", false, { ...unswapped, engine: "Shared" }],
  ["system tables are not readable", false, denied],
])("a swap exception when %s proves absence: %s", ([, proven, state]) =>
  Effect.gen(function* () {
    const step = { target: "t", to: "u", sql: "EXCHANGE" };
    expect(yield* exchangeAbsent("a", step, ["1", "2"])).toBe(proven);
    expect(yield* exchangeRejected("a", step, ["1", "2"])).toBe(proven);
  }).pipe(Effect.provide(server({ state }))),
);

it.effect.each<readonly [string, Answers["log"]]>([
  ["is missing", []],
  ["is not readable", denied],
  ["reports success", [{ ...rejected, type: "QueryFinish" }]],
  ["belongs to another statement", [{ ...rejected, matches: 0 }]],
  ["is ambiguous", [rejected, rejected]],
])("an absent object proves nothing when the query log %s", ([, log]) =>
  Effect.gen(function* () {
    expect(yield* createRejected("a", "t", "CREATE")).toBe(false);
  }).pipe(Effect.provide(server({ log }))),
);
