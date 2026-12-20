import * as Effect from "effect/Effect";
import { AnalysisEngine } from "@clickbox/core";
import { editorTokens } from "@clickbox/core/lexer";
import {
  adaptLocal,
  readSchema,
  validateReplay,
  type Snapshot,
} from "@clickbox/migrations/local";
import type { MigrationSteps } from "@clickbox/migrations/source";
import { resultType, typeOf, type Fields } from "clickbox/sql";
import { analyze, InvalidQuery } from "./index.ts";
import { diagnostic } from "./diagnostics.ts";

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
  destination: string;
  review: string[];
};
// "unsupported" views have no readable source or destination.
// "undescribed" views have both, but their projection could not be typed.
type Limitation = { view: string; reason: "unsupported" | "undescribed" };
export const inspect = Effect.fn("Impact.inspect")(function* (
  steps: MigrationSteps,
  names?: ReadonlySet<string>,
) {
  const db = yield* AnalysisEngine;
  const tables = yield* readSchema(
    { rows: (query, bindings) => db.rows(query, bindings ?? {}) },
    names,
  );
  // Local replay erases replication details. Compare columns only for these
  // objects so neither engine equivalence nor an engine change is inferred.
  const { local } = yield* adaptLocal(steps);
  const adapted = local
    .filter((s, i) => s.sql !== steps[i]?.sql)
    .map((s) => s.target);
  const views: View[] = [];
  const limitations: Limitation[] = [];
  for (const table of tables.filter((t) => t.engine === "MaterializedView")) {
    const step = steps.findLast((s) => s.target === table.name);
    const sql = step?.kind === "view" ? step.sql : table.sql;
    const tokens = yield* editorTokens(sql);
    const to = tokens.findIndex((t) => t.text.toUpperCase() === "TO");
    const select = tokens.find((t) => t.text.toUpperCase() === "SELECT");
    const destination = tokens[to + 1]?.text;
    const info =
      destination && to >= 0
        ? yield* Effect.option(
            validateReplay([
              {
                kind: "view",
                sql,
                path: table.name,
                target: table.name,
                destination,
                digest: "",
              },
            ]),
          )
        : undefined;
    const edge = info?._tag === "Some" ? info.value.get(table.name) : undefined;
    if (!edge || !select) {
      limitations.push({ view: table.name, reason: "unsupported" });
      continue;
    }
    const projection = Buffer.from(sql)
      .toString("utf8", select.begin)
      .replace(/;\s*$/, "");
    const description = yield* Effect.result(analyze(projection));
    const target = new Map(
      tables.find((t) => t.name === edge.destination)?.columns,
    );
    const review: string[] = [];
    if (description._tag === "Failure")
      limitations.push({ view: table.name, reason: "undescribed" });
    else
      for (const [name, type] of Object.entries(description.success.row)) {
        if (target.get(name) !== type)
          review.push(
            name +
              " " +
              type +
              " → " +
              (target.get(name) ?? "missing") +
              " destination",
          );
      }
    views.push({ name: table.name, ...edge, review });
  }
  return { tables, views, limitations, adapted };
});
type State = Effect.Success<ReturnType<typeof inspect>> & {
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
      if (affected.has(v.source) || affected.has(v.name))
        affected.add(v.destination);
  }
  const views = [
    ...new Set(
      edges
        .filter(
          (v) =>
            affected.has(v.name) ||
            affected.has(v.source) ||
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
