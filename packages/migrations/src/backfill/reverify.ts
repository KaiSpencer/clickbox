import { parseExact } from "@clickbox/core/exact";
import { isDeepStrictEqual } from "node:util";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { fault, type Snapshot } from "../schema.ts";
import type { MigrationSteps } from "../source.ts";
import { compareDefinitions, replay } from "./checked.ts";
import type { Planned } from "./planner.ts";
import type { Checked } from "./ranges.ts";
import { checkStored, originalColumns } from "./scaffold.ts";

const Column = Schema.Struct({
  name: Schema.String,
  data_type: Schema.Unknown,
  default_specifier: Schema.optional(Schema.String),
  default_expression: Schema.optional(Schema.Unknown),
  ttl: Schema.optional(Schema.Unknown),
});
const Table = Schema.Struct({
  columns_list: Schema.StructWithRest(
    Schema.Struct({
      columns: Schema.Struct({ children: Schema.Array(Column) }),
    }),
    [Schema.Record(Schema.String, Schema.Unknown)],
  ),
  storage: Schema.Unknown,
});
const read = Effect.fnUntraced(function* (sql: string) {
  const { columns_list, storage } = yield* Schema.decodeUnknownEffect(Table)(
    yield* parseExact(sql),
  );
  const { columns, ...rest } = columns_list;
  return {
    columns: new Map(columns.children.map((c) => [c.name, c])),
    // Indexes, projections and constraints, and what follows the columns.
    rest: [rest, storage],
  };
});

// Every name in a statement, and whether it can also mean columns by a pattern.
const mentioned = (tree: unknown) => {
  const names = new Set<string>();
  let pattern = false;
  JSON.stringify(tree, (key, value) => {
    if (key === "type" && /Asterisk|Columns/.test(String(value)))
      pattern = true;
    if (typeof value === "string") names.add(value);
    return value;
  });
  return { names, pattern };
};

/**
 * A job whose batches are all checked, but that was never verified as a whole,
 * can be verified against a changed schema if only columns of its source changed
 * that it does not use. The check of the whole range then decides. `create`
 * accepted the definitions in `checked`, so compare with those. Returns the name
 * of the view.
 */
export const checkFirstReverify = Effect.fn("Backfill.checkFirstReverify")(
  function* (
    { name, spec, sql, verify }: Planned,
    checked: Checked | undefined,
    expected: Snapshot,
    applied: MigrationSteps,
  ) {
    const { source, destination } = spec;
    const refuse = (reason: string) =>
      fault(
        name,
        `The schema changed before this job was verified. ${reason} Restore the earlier definition and check backfill status, or start over with a new destination table and a new job.`,
      );
    if (!checked)
      return yield* refuse(
        'The job has no "checked" definitions, so Clickbox can\'t tell what changed.',
      );
    const view = yield* compareDefinitions(
      name,
      spec,
      checked,
      expected,
      applied,
      "reverify",
    );
    const table = expected.find((t) => t.name === source)!;
    const definition = (n: string) => expected.find((t) => t.name === n)!.sql;
    const uses = mentioned(
      yield* Effect.all([parseExact(sql), parseExact(verify)]),
    );
    const compare = Effect.fnUntraced(function* (from: string, to: string) {
      const [before, after] = yield* Effect.all([read(from), read(to)]);
      const all = new Set([...before.columns.keys(), ...after.columns.keys()]);
      const names = [...uses.names];
      // A nested column can follow its table, as in `sales.n.b`.
      const named = [...all].filter(
        (c) =>
          uses.pattern || names.some((n) => n === c || n.endsWith("." + c)),
      );
      const used = new Set(named);
      // A default or an alias reads other columns. The set grows meanwhile.
      for (const column of used)
        for (const { columns } of [before, after])
          for (const n of mentioned(columns.get(column)?.default_expression)
            .names)
            if (all.has(n)) used.add(n);
      for (const column of used) {
        const a = before.columns.get(column);
        const b = after.columns.get(column);
        const what = !b
          ? "is gone"
          : !a
            ? "is new, and the job uses this name"
            : !isDeepStrictEqual(a.data_type, b.data_type)
              ? "has another type now"
              : !isDeepStrictEqual(a, b)
                ? "has another default or TTL now"
                : undefined;
        if (what)
          return {
            named,
            reason: `Column ${column} of ${source}, which this job uses, ${what}.`,
          };
      }
      return {
        named,
        reason: isDeepStrictEqual(before.rest, after.rest)
          ? undefined
          : `More than the columns of ${source} changed, such as an index, its sorting key, its TTL or a setting.`,
      };
    });
    let result = yield* compare(checked.source, table.sql);
    if (result.reason) {
      // Another version of the embedded engine can print it differently.
      const [before, after] = yield* replay(name, spec, [
        checked,
        {
          source: table.sql,
          destination: definition(destination),
          view: definition(view),
        },
      ]);
      const sqlOf = (s: Snapshot) => s.find((t) => t.name === source)!.sql;
      result = yield* compare(sqlOf(before!), sqlOf(after!));
    }
    if (result.reason) return yield* refuse(result.reason);
    // A column can have been dropped and added again with the same definition.
    // This follows the columns that a default reads where that matters.
    const problem =
      "This job can't be verified with the changed schema, and a new one needs a new destination table.";
    yield* checkStored(
      name,
      result.named,
      table,
      yield* originalColumns(applied, source),
      problem,
    );
    const target = expected.find((t) => t.name === destination)!;
    yield* checkStored(
      name,
      target.columns.map(([c]) => c),
      target,
      yield* originalColumns(applied, destination),
      problem,
    );
    return view;
  },
);
