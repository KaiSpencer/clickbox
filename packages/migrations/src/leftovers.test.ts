import * as NodeServices from "@effect/platform-node/NodeServices";
import { Database } from "@clickbox/core";
import { expect, it } from "@effect/vitest";
import { Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { parseChanges } from "./generate.ts";
import { additions, notReady } from "./leftovers.ts";

const T = "CREATE TABLE t (id UInt8) ENGINE=MergeTree ORDER BY id";
const lefts = Effect.fnUntraced(
  function* (sql: string[]) {
    const steps = yield* parseChanges(sql.map((s) => s + ";"));
    const added = yield* additions(steps);
    return (added.get(steps.at(-1)!.path) ?? []).map(
      (p) => `${p.kind} ${p.name} ${p.known ? "known" : "new"}`,
    );
  },
  Effect.scoped,
  Effect.provide(NodeServices.layer),
);

const drop = "ALTER TABLE t DROP COLUMN c";
const add = "ALTER TABLE t ADD COLUMN c UInt8";
it.effect.each<readonly [string[], string[]]>([
  [[T, add], ["column c new"]],
  [[T, add, drop, add], ["column c known"]],
  [[T, drop, "ALTER TABLE t ADD INDEX c id TYPE minmax"], ["index c new"]],
  [
    [
      T,
      "ALTER TABLE t DROP INDEX IF EXISTS x",
      "ALTER TABLE t ADD INDEX IF NOT EXISTS `x` id TYPE minmax",
    ],
    ["index x known"],
  ],
  [[T, "ALTER TABLE t RENAME COLUMN c TO d", add], ["column c known"]],
  // A Nested column has a file for each of its fields.
  [
    [T, drop, "ALTER TABLE t ADD COLUMN c.x Array(UInt8)"],
    ["column c.x known"],
  ],
  [[T, drop, "ALTER TABLE t ADD COLUMN cc UInt8"], ["column cc new"]],
  [
    [T, drop, "ALTER TABLE t ADD COLUMN a UInt8, ADD COLUMN c UInt8"],
    ["column a new", "column c known"],
  ],
  [
    [T, drop, T.replace("TABLE t", "TABLE IF NOT EXISTS t"), add],
    ["column c known"],
  ],
  [[T, "ALTER TABLE t ADD COLUMN exists UInt8"], ["column exists new"]],
  // The parser reads escapes in a quoted name.
  [[T, drop, "ALTER TABLE t ADD COLUMN `\\x63` UInt8"], ["column c known"]],
  [
    [
      T,
      "ALTER TABLE t DROP INDEX x",
      "ALTER TABLE t ADD INDEX `\\x78` id TYPE minmax SETTINGS alter_sync = 1",
    ],
    ["index x known"],
  ],
  // The files belong to the table, not to its name.
  [[T, drop, "DROP TABLE t", T, add], ["column c new"]],
  [
    [T, drop, "RENAME TABLE t TO u", "ALTER TABLE u ADD COLUMN c UInt8"],
    ["column c known"],
  ],
  [[T, drop, "EXCHANGE TABLES t AND u", add], ["column c new"]],
  [
    [T, drop, "EXCHANGE TABLES t AND u", "ALTER TABLE u ADD COLUMN c UInt8"],
    ["column c known"],
  ],
])("follows a name that was removed: %s", ([sql, expected]) =>
  Effect.gen(function* () {
    expect(yield* lefts(sql)).toEqual(expected);
  }),
);

it.effect("a drop that is never sent removes nothing", () =>
  Effect.gen(function* () {
    const steps = yield* parseChanges(
      [T, "ALTER TABLE t DROP COLUMN IF EXISTS c", add].map((s) => s + ";"),
    );
    const added = yield* additions(steps, new Set([steps[1]!.path]));
    expect(added.get(steps[2]!.path)).toMatchObject([{ known: false }]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// Another index of the table has 1000 bytes in the first part, and 200 in each
// part that an insert adds. The files that are left have 100.
const inserting = (inserts: number, known = true) => {
  let parts = 1;
  const db = Layer.succeed(Database)({
    rows: (sql: string) =>
      Effect.sync(() => {
        if (sql.includes("system.tables"))
          return [{ engine: "MergeTree", empty: 0 }];
        if (sql.includes("system.mutations")) return [{ running: 0 }];
        if (sql.includes("system.parts_columns")) return [];
        const size = 1000 + 200 * (parts - 1);
        if (sql.includes("system.parts "))
          return [
            { bytes: String(size + 100), visible: parts, parts: String(parts) },
            inserts-- > 0 && parts++,
          ].slice(0, 1);
        return [{ bytes: String(size) }];
      }),
    command: () => Effect.die("Unexpected write"),
    append: () => Effect.die("Unexpected write"),
  });
  return notReady("t", [{ kind: "index", name: "x", known }]).pipe(
    Effect.provide(db),
  );
};
it.effect("finds index files while inserts change the sizes", () =>
  Effect.gen(function* () {
    const check = Effect.fnUntraced(function* (inserts: number, known = true) {
      const fiber = yield* Effect.forkChild(inserting(inserts, known));
      yield* TestClock.adjust("1 minute");
      return yield* Fiber.join(fiber);
    });
    expect(yield* check(3)).toMatch(/Run OPTIMIZE TABLE t FINAL/);
    for (const known of [true, false])
      expect(yield* check(Infinity, known)).toMatch(
        /changed during every check/,
      );
  }),
);

it.effect.each<readonly ["column" | "index", string]>([
  ["column", "system.parts_columns"],
  ["index", "system.parts"],
])("does not take hidden parts for a finished cleanup: %s", ([kind, table]) =>
  Effect.gen(function* () {
    const check = (empty: 0 | 1) =>
      notReady("t", [{ kind, name: "x", known: true }]).pipe(
        Effect.provideService(Database, {
          rows: (sql: string) =>
            Effect.succeed([
              sql.includes("FROM system.tables")
                ? { engine: "MergeTree", empty }
                : {
                    files: 0,
                    visible: 0,
                    running: 0,
                    bytes: "0",
                    parts: "0:0",
                  },
            ]),
          command: () => Effect.die("Unexpected write"),
          append: () => Effect.die("Unexpected write"),
        }),
      );
    expect(yield* check(0)).toContain(`row policy on ${table}.`);
    expect(yield* check(1)).toBeUndefined();
  }),
);
