import * as Effect from "effect/Effect";
import { storedParts, viewParts } from "@clickbox/migrations/definition";
import { stateType } from "@clickbox/migrations/state-type";
import { validateReplay } from "@clickbox/migrations/validate";
import type { Snapshot } from "@clickbox/migrations/local";
import type { MigrationSteps } from "@clickbox/migrations/source";
import { resultType, typeOf, type Fields } from "clickbox/sql";
import { analyze, describeView, InvalidQuery } from "./index.ts";
import { diagnostic } from "./diagnostics.ts";
import { creates, objectOf } from "@clickbox/migrations/objects";

function fields(values: Fields, output = false) {
  return Object.entries(values).map(([name, sql]) => ({
    name,
    sql,
    ts: output ? resultType(sql) : typeOf(sql),
  }));
}
export const contract = Effect.fn("Impact.contract")(function* (sql: string) {
  const result = yield* Effect.result(analyze(sql));
  if (result._tag === "Failure") {
    const error = diagnostic(result.failure);
    return {
      error,
      mismatch:
        result.failure instanceof InvalidQuery
          ? result.failure.mismatch
          : undefined,
    };
  }
  const value = result.success;
  const dynamic = value.kind === "query" && !!value.dynamic;
  return {
    kind: value.kind,
    dynamic,
    params: fields(value.params),
    row: dynamic ? [] : fields(value.row, value.kind === "query"),
  };
});
export type Contract = Effect.Success<ReturnType<typeof contract>>;
type View = {
  name: string;
  source: string;
  joined?: readonly string[];
  destination: string;
  review: string[];
};
// stateType keeps the argument of count if Nullable is anywhere in it, even in
// an enum label or a field name. Those do not change what count stores.
const stored = (state: string) =>
  state.startsWith("AggregateFunction(count, ") &&
  !/\bNullable\(/.test(
    state.replace(/'(?:[^'\\]|\\.|'')*'|`(?:[^`\\]|\\.)*`/gs, ""),
  )
    ? "AggregateFunction(count)"
    : stateType(state);
// Whether a column stores what a view writes to it. ClickHouse keeps values with
// the same type in a SimpleAggregateFunction, and merges states that only
// differ in LowCardinality or in the argument of count.
const stores = (column: string, type: string) =>
  column === type ||
  (column.startsWith("SimpleAggregateFunction(") &&
    column.endsWith(", " + type + ")")) ||
  ([column, type].every((t) => t.startsWith("AggregateFunction(")) &&
    stored(column) === stored(type));
const reads = (view: View) => [view.source, ...(view.joined ?? [])];
// "unsupported" views have no readable source or destination.
// "undescribed" views have both, but their projection could not be described.
type Limitation = { view: string; reason: "unsupported" | "undescribed" };
// Browser-safe: callers supply the schema snapshot and definitions.
export const reviewViews = Effect.fn("Impact.reviewViews")(function* (
  tables: Snapshot,
  steps: MigrationSteps,
) {
  const views: View[] = [];
  const limitations: Limitation[] = [];
  for (const table of tables.filter(
    (t) => objectOf(t.engine) === "materialized view",
  )) {
    const step = steps.findLast((s) => s.target === table.name);
    const sql =
      step && creates(step, "materialized view") ? step.sql : table.sql;
    // A view without a TO table writes to itself.
    const own = yield* storedParts(sql);
    const parts = own
      ? { ...own, destination: table.name }
      : yield* viewParts(sql);
    const info = parts
      ? yield* Effect.option(
          validateReplay([
            // A view that replaces its table is only valid after it. This
            // reads no more than the names, so any columns and engine will do.
            ...(parts.replaces
              ? [
                  {
                    kind: "create" as const,
                    sql: `CREATE TABLE ${parts.destination} (x UInt8) ENGINE = MergeTree ORDER BY x`,
                    path: parts.destination,
                    target: parts.destination,
                    digest: "",
                  },
                ]
              : []),
            {
              ...(own
                ? { kind: "storedView" as const }
                : { kind: "view" as const, destination: parts.destination }),
              sql,
              path: table.name,
              target: table.name,
              digest: "",
            },
          ]),
        )
      : undefined;
    const edge = info?._tag === "Some" ? info.value.get(table.name) : undefined;
    if (!edge || !parts) {
      limitations.push({ view: table.name, reason: "unsupported" });
      continue;
    }
    const description = yield* Effect.result(describeView(parts.select));
    const target = new Map(
      tables.find((t) => t.name === edge.destination)?.columns,
    );
    const review: string[] = [];
    if (description._tag === "Failure")
      limitations.push({ view: table.name, reason: "undescribed" });
    else
      for (const { name, type } of description.success) {
        const column = target.get(name);
        if (column === undefined || !stores(column, type))
          review.push(
            name + " " + type + " → " + (column ?? "missing") + " destination",
          );
      }
    // Tables read by a join or subquery also affect the destination.
    const known = new Set(tables.map((t) => t.name));
    const joined = [...edge.sources, ...edge.members].filter(
      (name) => name !== edge.source && known.has(name),
    );
    views.push({
      name: table.name,
      source: edge.source,
      ...(joined.length ? { joined } : {}),
      destination: edge.destination,
      review,
    });
  }
  return { views, limitations };
});
type State = Effect.Success<ReturnType<typeof reviewViews>> & {
  tables: Snapshot;
  adapted: readonly string[];
  contracts: Map<string, Contract>;
};
function delta(before: Snapshot, after: Snapshot, adapted: Set<string>) {
  const names = new Set([...before, ...after].map((t) => t.name));
  return [...names].sort().flatMap((name) => {
    const a = before.find((t) => t.name === name),
      b = after.find((t) => t.name === name);
    if (
      (a?.sql === b?.sql || adapted.has(name)) &&
      JSON.stringify(a?.columns) === JSON.stringify(b?.columns)
    )
      return [];
    const left = new Map(a?.columns),
      right = new Map(b?.columns);
    const columns = [...new Set([...left.keys(), ...right.keys()])]
      .filter(
        (c) =>
          left.get(c) !== right.get(c) ||
          a?.columns.findIndex(([n]) => n === c) !==
            b?.columns.findIndex(([n]) => n === c),
      )
      .map((column) => ({
        column,
        before: left.get(column),
        after: right.get(column),
        from: a?.columns.findIndex(([n]) => n === column),
        to: b?.columns.findIndex(([n]) => n === column),
      }));
    return [
      { name, status: !a ? "added" : !b ? "removed" : "changed", columns },
    ];
  });
}
export function compare(base: "history" | "live", before: State, after: State) {
  const adapted = new Set([...before.adapted, ...after.adapted]);
  // Both sides of a history comparison are adapted the same way, so their
  // definitions stay comparable. Live definitions keep replication details.
  const objects = delta(
    before.tables,
    after.tables,
    base === "live" ? adapted : new Set(),
  );
  const affected = new Set(objects.map((o) => o.name));
  const edges = [...before.views, ...after.views];
  for (let size = -1; size !== affected.size;) {
    size = affected.size;
    for (const v of edges)
      if (reads(v).some((t) => affected.has(t)) || affected.has(v.name))
        affected.add(v.destination);
  }
  const views = [
    ...new Set(
      edges
        .filter(
          (v) =>
            affected.has(v.name) ||
            reads(v).some((t) => affected.has(t)) ||
            affected.has(v.destination),
        )
        .map((v) => v.name),
    ),
  ]
    .sort()
    .map((name) => ({
      name,
      before: before.views.find((v) => v.name === name),
      after: after.views.find((v) => v.name === name),
    }));
  const contracts = Array.from(after.contracts, ([file, next]) => {
    const prev = before.contracts.get(file)!;
    const status = next.error
      ? prev.error
        ? "invalid"
        : "broken"
      : prev.error
        ? "fixed"
        : next.dynamic
          ? "indeterminate"
          : JSON.stringify(prev) === JSON.stringify(next)
            ? "unchanged"
            : "changed";
    return { file, status, before: prev, after: next };
  });
  const count = (status: string) =>
    contracts.filter((c) => c.status === status).length;
  return {
    version: 1,
    base,
    candidate: "desired",
    objects,
    columnsOnly: [...adapted].sort(),
    contracts,
    views,
    // Report only what this change makes uncertain. An undescribed view
    // matters once the change reaches it. A view without readable edges
    // could depend on any changed object.
    limitations: [
      ...new Set(
        [...before.limitations, ...after.limitations]
          .filter((l) =>
            l.reason === "undescribed"
              ? views.some((v) => v.name === l.view)
              : objects.length > 0,
          )
          .map((l) =>
            l.reason === "undescribed"
              ? "Cannot describe view " +
                l.view +
                ". Review its destination columns manually."
              : "Unsupported view definition " +
                l.view +
                ". Its dependencies are unknown. Review it manually.",
          ),
      ),
    ].sort(),
    summary: {
      changed: count("changed"),
      broken: count("broken"),
      fixed: count("fixed"),
      indeterminate: count("indeterminate"),
      views: views.length,
    },
  };
}
export type Impact = ReturnType<typeof compare>;
