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
      (p) => `${p.kind} ${p.name} ${p.left}`,
    );
  },
  Effect.scoped,
  Effect.provide(NodeServices.layer),
);

const drop = "ALTER TABLE t DROP COLUMN c";
const add = "ALTER TABLE t ADD COLUMN c UInt8";
it.effect.each<readonly [string[], string[]]>([
  [[T, add], ["column c undefined"]],
  [[T, add, drop, add], ["column c dropped"]],
  [
    [T, drop, "ALTER TABLE t ADD INDEX c id TYPE minmax"],
    ["index c undefined"],
  ],
  [
    [
      T,
      "ALTER TABLE t DROP INDEX IF EXISTS x",
      "ALTER TABLE t ADD INDEX IF NOT EXISTS `x` id TYPE minmax",
    ],
    ["index x dropped"],
  ],
  [[T, "ALTER TABLE t RENAME COLUMN c TO d", add], ["column c renamed"]],
  // A Nested column has a file for each of its fields.
  [
    [T, drop, "ALTER TABLE t ADD COLUMN c.x Array(UInt8)"],
    ["column c.x dropped"],
  ],
  [[T, drop, "ALTER TABLE t ADD COLUMN cc UInt8"], ["column cc undefined"]],
  [
    [T, drop, "ALTER TABLE t ADD COLUMN a UInt8, ADD COLUMN c UInt8"],
    ["column a undefined", "column c dropped"],
  ],
  [
    [T, drop, T.replace("TABLE t", "TABLE IF NOT EXISTS t"), add],
    ["column c dropped"],
  ],
  [[T, "ALTER TABLE t ADD COLUMN exists UInt8"], ["column exists undefined"]],
  // The files belong to the table, not to its name.
  [[T, drop, "DROP TABLE t", T, add], ["column c undefined"]],
  [
    [T, drop, "RENAME TABLE t TO u", "ALTER TABLE u ADD COLUMN c UInt8"],
    ["column c dropped"],
  ],
  [[T, drop, "EXCHANGE TABLES t AND u", add], ["column c undefined"]],
  [
    [T, drop, "EXCHANGE TABLES t AND u", "ALTER TABLE u ADD COLUMN c UInt8"],
    ["column c dropped"],
  ],
])("follows a name that was removed: %s", ([sql, expected]) =>
  Effect.gen(function* () {
    expect(yield* lefts(sql)).toEqual(expected);
  }),
);

it.effect("a drop that is never sent does not hide a rename", () =>
  Effect.gen(function* () {
    const steps = yield* parseChanges(
      [
        T,
        "ALTER TABLE t RENAME COLUMN c TO d",
        "ALTER TABLE t DROP COLUMN IF EXISTS c",
        add,
      ].map((s) => s + ";"),
    );
    const added = yield* additions(steps, new Set([steps[2]!.path]));
    expect(added.get(steps[3]!.path)).toMatchObject([{ left: "renamed" }]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
