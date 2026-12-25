import { Database } from "@clickbox/core";
import { parseExact } from "@clickbox/core/exact";
import { migrationStatements } from "@clickbox/core/lexer";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { isDeepStrictEqual } from "node:util";
import { fault, hash, type Snapshot } from "../schema.ts";
import {
  configV2,
  daysOf,
  filtered,
  intervals,
  predicate,
  type Partition,
  type Spec,
} from "./ranges.ts";
import { namesIn, parseFilter } from "./filter.ts";
import { unclear } from "./visible.ts";

const ident = Schema.Struct({
  type: Schema.Literal("Identifier"),
  name: Schema.String,
});
const insert = Schema.Struct({
  type: Schema.Literal("InsertQuery"),
  table: ident,
  database: Schema.optional(Schema.Never),
  columns: Schema.optional(Schema.Struct({ children: Schema.Array(ident) })),
  select: Schema.Struct({
    list_of_selects: Schema.Struct({
      children: Schema.Tuple([
        Schema.Struct({
          type: Schema.Literal("SelectQuery"),
          where: Schema.Unknown,
          tables: Schema.Struct({
            children: Schema.Tuple([
              Schema.Struct({
                table_expression: Schema.Struct({
                  database_and_table_name: Schema.Struct({
                    name: Schema.String,
                  }),
                }),
              }),
            ]),
          }),
        }),
      ]),
    }),
  }),
});
const storage = Schema.Struct({
  storage: Schema.Struct({ partition_by: Schema.optional(Schema.Unknown) }),
});
const fn = Schema.Struct({
  type: Schema.Literal("Function"),
  name: Schema.Literals(["toYYYYMM", "toYYYYMMDD", "toDate"]),
  arguments: Schema.Struct({ children: Schema.Tuple([ident]) }),
});
export function partitionOf(ast: unknown, spec: Spec): Partition | undefined {
  if (!Schema.is(storage)(ast)) return;
  const key = ast.storage.partition_by;
  if (
    Schema.is(ident)(key) &&
    spec.range.type === "Date" &&
    daysOf(spec.range) === undefined &&
    key.name === spec.range.column
  )
    return "Date";
  if (
    Schema.is(fn)(key) &&
    key.arguments.children[0].name === spec.range.column
  )
    return key.name;
}
const parse = (sql: string, name: string) =>
  parseExact(sql).pipe(
    Effect.mapError(() =>
      fault(name, "Cannot parse bounded SQL or table definition."),
    ),
  );
const parameter = Schema.Struct({
  type: Schema.Literal("QueryParameter"),
  name: Schema.String,
  param_type: Schema.String,
});
function parameters(node: unknown, found = new Map<string, string>()) {
  if (Schema.is(parameter)(node)) {
    const previous = found.get(node.name);
    found.set(
      node.name,
      previous !== undefined && previous !== node.param_type
        ? "conflicting"
        : node.param_type,
    );
  } else if (node && typeof node === "object")
    for (const child of Object.values(node)) parameters(child, found);
  return found;
}
// Whether a statement has a SETTINGS or INTO OUTFILE clause anywhere. A column
// can have such a name.
export const hasSettings = (node: unknown): boolean =>
  !!node &&
  typeof node === "object" &&
  (("type" in node && node.type === "SetQuery") ||
    ("out_file" in node && !!node.out_file) ||
    Object.values(node).some(hasSettings));
export const decodeSpec = (raw: string, name: string) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(configV2))(raw, {
    onExcessProperty: "error",
  }).pipe(
    Effect.mapError(() => fault(name, "Invalid version 2 backfill.json.")),
  );
export const loadDefinition = Effect.fn("Backfill.definition")(function* (
  name: string,
  spec: Spec,
  sql: string,
  verify: string,
) {
  for (const query of [sql, verify]) {
    const parts = yield* migrationStatements(query).pipe(
      Effect.mapError(() => fault(name, "Invalid SQL.")),
    );
    if (parts.length !== 1 || hasSettings(yield* parse(query, name)))
      return yield* fault(
        name,
        "Use one statement without SETTINGS or OUTFILE.",
      );
  }
  const ast = yield* parse(sql, name);
  const { source, destination, range } = spec;
  // Without quotes, a column named null would be the value.
  const where = filtered(
    predicate({ ...range, column: "`" + range.column + "`" }),
    spec.filter,
  );
  const base = `INSERT INTO ${destination} SELECT 1 FROM ${source} WHERE ${where}`;
  const expected = yield* parse(base, name);
  if (
    !Schema.is(insert)(ast) ||
    !Schema.is(insert)(expected) ||
    ast.table.name !== destination ||
    !isDeepStrictEqual(
      ast.select.list_of_selects.children[0].tables,
      expected.select.list_of_selects.children[0].tables,
    ) ||
    !isDeepStrictEqual(
      ast.select.list_of_selects.children[0].where,
      expected.select.list_of_selects.children[0].where,
    )
  )
    return yield* fault(
      name,
      "Expected a single INSERT INTO " +
        destination +
        " SELECT ... FROM " +
        source +
        " WHERE " +
        where +
        ". FROM can't have FINAL, a join or ARRAY JOIN.",
    );
  const check = yield* parse(verify, name);
  const bindings = parameters(check);
  const inputs = parameters(ast);
  const type = range.type === "DateTime" ? "UInt32" : range.type;
  if (
    !/^SELECT\s/i.test(verify) ||
    !Schema.is(Schema.Struct({ type: Schema.Literal("SelectWithUnionQuery") }))(
      check,
    ) ||
    bindings.get("from") !== type ||
    bindings.get("to") !== type ||
    bindings.size !== 2 ||
    inputs.size !== 2 ||
    inputs.get("from") !== type ||
    inputs.get("to") !== type
  )
    return yield* fault(
      name,
      "Use one verification SELECT with typed from and to parameters.",
    );
  return { name, spec, sql, verify, ast, check };
});
export type Definition = Effect.Success<ReturnType<typeof loadDefinition>>;

// Compare the entire AST so extra clauses, aliases and nested expressions cannot
// acquire parallel eligibility just by matching a projection prefix.
const independent = Effect.fn("Backfill.independent")(function* (
  job: Definition,
  source: Snapshot[number],
  destination: Snapshot[number],
) {
  const { ast, spec, name } = job;
  const names =
    ast.columns?.children.map((c) => c.name) ??
    destination.columns.map(([c]) => c);
  if (
    daysOf(spec.range) !== undefined ||
    !names.includes(spec.range.column) ||
    !names.every((c) => /^[A-Za-z_]\w*$/.test(c)) ||
    !["Memory", "MergeTree", "ReplicatedMergeTree"].includes(destination.engine)
  )
    return false;
  const prefix =
    "INSERT INTO " +
    spec.destination +
    (ast.columns ? " (" + names.join(",") + ")" : "") +
    " SELECT ";
  const suffix = " FROM " + spec.source + " WHERE " + predicate(spec.range);
  const key = spec.range.column;
  const same = (c: string) =>
    source.columns.some(
      ([n, t]) =>
        n === c && destination.columns.some(([d, u]) => d === c && t === u),
    );
  if (!same(key)) return false;
  if (
    names.every(same) &&
    isDeepStrictEqual(
      ast,
      yield* parse(prefix + names.join(",") + suffix, name),
    )
  )
    return true;
  return (
    names.length === 2 &&
    names[0] === key &&
    destination.columns.some(([c, t]) => c === names[1] && t === "UInt64") &&
    isDeepStrictEqual(
      ast,
      yield* parse(
        prefix + key + ", count() AS " + names[1] + suffix + " GROUP BY " + key,
        name,
      ),
    )
  );
});
// Without a time zone in its SQL or its column, a day begins when the server or
// the session that created the table says so. The batches of a job must agree.
export const followsServer = (range: Spec["range"], type: string) =>
  daysOf(range) === true && type === "DateTime";
export const planDefinition = Effect.fn("Backfill.planDefinition")(function* (
  job: Definition,
  objects: Snapshot,
) {
  const { name, spec, sql, verify } = job;
  const source = objects.find((t) => t.name === spec.source),
    destination = objects.find((t) => t.name === spec.destination);
  const type = source?.columns.find(([c]) => c === spec.range.column)?.[1];
  const zone = daysOf(spec.range);
  if (zone !== undefined && (!type || !/^DateTime(\('[^']*'\))?$/.test(type)))
    return yield* fault(
      name,
      `Expected managed tables, and a DateTime column for toDate. ${spec.range.column} ${type ? "has type " + type : "is missing"}.`,
    );
  if (typeof zone === "string" && spec.strategy === "partition")
    return yield* fault(
      name,
      `The partitions of ${spec.source} may follow another time zone than '${zone}'. Use --strategy range.`,
    );
  if (
    !source ||
    !destination ||
    !type ||
    !(spec.range.type === "UInt64"
      ? /^UInt(8|16|32|64)$/.test(type)
      : spec.range.type === "Date"
        ? zone !== undefined || type === "Date"
        : type === "DateTime('UTC')" ||
          (type === "DateTime" && spec.strategy === "range"))
  )
    return yield* fault(
      name,
      "Expected managed tables and a matching range column. DateTime partitions require DateTime('UTC').",
    );
  const partition =
    spec.strategy === "partition"
      ? partitionOf(yield* parse(source.sql, name), spec)
      : undefined;
  const layout = yield* Effect.try({
    try: () => intervals(spec, partition),
    catch: (e) =>
      fault(name, e instanceof Error ? e.message : "Invalid range."),
  });
  if (
    (spec.concurrency ?? 1) > 1 &&
    !(yield* independent(job, source, destination))
  )
    return yield* fault(
      name,
      "Parallel execution requires a direct key-preserving copy or grouped count into Memory or MergeTree. Use concurrency 1 for custom SQL.",
    );
  const revision = hash([
    2,
    {
      ...spec,
      range: {
        column: spec.range.column,
        type,
        ...layout.full,
      },
    },
    sql,
    verify,
    partition,
    layout.batches,
  ]);
  const columns = [
    ...new Set([
      spec.range.column,
      ...(spec.filter === undefined
        ? []
        : namesIn(
            yield* parseFilter(spec.filter).pipe(
              Effect.mapError(() => fault(name, "Cannot read the filter.")),
            ),
          )),
    ]),
  ];
  // `checkFilter` proves the rest of a job with a filter.
  const reason = unclear(job.ast, spec.range.column);
  return {
    name,
    spec,
    sql,
    verify,
    revision,
    partition,
    followsServer: followsServer(spec.range, type),
    unclear: reason,
    // What the comparison with and without WHERE reads.
    columns,
    ...layout,
  };
});
export type Planned = Effect.Success<ReturnType<typeof planDefinition>>;

const part = Schema.Struct({
  partition: Schema.String,
  rows: Schema.String,
  bytes: Schema.String,
  uncompressed: Schema.String,
});
export const estimate = Effect.fn("Backfill.estimate")(function* (
  job: Planned,
) {
  if (!job.partition) return;
  const db = yield* Database;
  const parts = yield* db.rows(
    "SELECT partition, toString(sum(rows)) AS estimated_rows, toString(sum(data_compressed_bytes)) AS bytes, toString(sum(data_uncompressed_bytes)) AS uncompressed FROM system.parts WHERE active AND database=currentDatabase() AND table={src:String} GROUP BY partition",
    { src: job.spec.source },
  );
  const byKey = new Map<string, typeof part.Type>();
  for (const row of parts) {
    if (!Schema.is(Schema.Struct({ estimated_rows: Schema.String }))(row))
      return;
    const value = { ...row, rows: row.estimated_rows };
    if (!Schema.is(part)(value)) return;
    byKey.set(value.partition.replaceAll("'", ""), value);
  }
  const matched = job.batches.map((b) => byKey.get(b.partition!));
  if (!matched.some(Boolean)) return;
  const sum = (field: "rows" | "bytes" | "uncompressed") =>
    matched.reduce((n, p) => n + BigInt(p?.[field] ?? 0), 0n).toString();
  return {
    rows: sum("rows"),
    bytes: sum("bytes"),
    uncompressed: sum("uncompressed"),
    coverage: "whole source partitions including partial boundaries",
    batches: matched.map((p) => p ?? null),
  };
});
export const verified = (rows: readonly unknown[]) =>
  rows.length === 1 &&
  Schema.is(Schema.Struct({ ok: Schema.Literals([1, true]) }))(rows[0]);
