import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { parseChanges } from "./generate.ts";
import { additions } from "./leftovers.ts";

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
