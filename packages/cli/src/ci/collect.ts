import { contract, compare, inspect } from "@clickbox/analyzer/impact";
import type { Contract } from "@clickbox/analyzer/impact";
import { engineFor, openProject, Projects } from "@clickbox/analyzer/project";
import { inspectRead } from "@clickbox/analyzer/query";
import { AnalysisEngine } from "@clickbox/core";
import { hasLookup } from "@clickbox/core/functions";
import { editorTokens } from "@clickbox/core/lexer";
import { parseSql } from "@clickbox/core/parser";
import { adaptLocal } from "@clickbox/migrations/adapt";
import {
  checkJob,
  checkPlan,
  readJob,
  swappedBefore,
} from "@clickbox/migrations/backfill";
import type { Snapshot } from "@clickbox/migrations/local";
import { classify, exchange, rebuildsIn } from "@clickbox/migrations/model";
import { review } from "@clickbox/migrations/review";
import {
  adoptionSteps,
  externalSteps,
  InvalidMigration,
  load,
  type MigrationSteps,
  projectId,
} from "@clickbox/migrations/source";
import {
  validateDeployment,
  validateReplay,
  type ViewEdges,
} from "@clickbox/migrations/validate";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  cpSync,
  existsSync,
  globSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { executeCommand } from "../command.ts";
import { discover, display, InputError, project } from "../discovery.ts";
import { range } from "../report.ts";
import { digests, historyFaults, readHistory } from "./history.ts";
import type { Finding, Report } from "./report.ts";
import { checkoutSql, mergeProject } from "./tree.ts";
import { creates } from "@clickbox/migrations/objects";

type Target = ReturnType<typeof project>;

function queries(target: Target, benchmarks?: string) {
  let paths: string[];
  try {
    paths = discover(target, [], benchmarks);
  } catch (error) {
    // A project can hold a schema and no queries.
    if (error instanceof InputError && error.message.startsWith("No SQL files"))
      return new Map<string, string>();
    throw error;
  }
  return new Map(
    paths.map((path) => [
      display(target.root, path),
      readFileSync(path, "utf8"),
    ]),
  );
}

// A query that only moved is still the same query. Files are named as the
// branch names them.
function followMoves(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
  // Every SQL file that the branch removed. The configuration of the branch
  // does not always select the place that a query came from.
  gone: readonly string[],
) {
  const added = [...after].filter(([file]) => !before.has(file));
  const left = [...gone];
  // Each removed file can have moved to one place.
  const take = (sql: string) => {
    const at = left.indexOf(sql);
    if (at >= 0) left.splice(at, 1);
    return at >= 0;
  };
  const moved = new Map(
    [...before].map(([file, sql]) => {
      const at = after.has(file)
        ? -1
        : added.findIndex(([, text]) => text === sql);
      if (at < 0) return [file, sql];
      take(sql);
      return [added.splice(at, 1)[0]![0], sql];
    }),
  );
  for (const [file, sql] of added) if (take(sql)) moved.set(file, sql);
  return moved;
}

// Everything the schema of one commit says about its queries.
const inspectSide = Effect.fn("CI.side")(function* (
  target: Target,
  files: ReadonlyMap<string, string>,
) {
  const { root, migrations } = target;
  yield* openProject(
    root,
    join(root, "tsconfig.json"),
    migrations,
    existsSync(migrations) ? "history" : "desired",
  );
  const engine = yield* engineFor(root);
  const steps = (yield* Projects).sources(root);
  const state = yield* inspect(steps).pipe(Effect.provideContext(engine));
  const contracts = new Map<string, Contract>();
  // Queries that the engine could not describe, which may still be valid.
  const failures = new Map<string, string>();
  for (const [file, sql] of files) {
    const result = yield* contract(sql).pipe(Effect.provideContext(engine));
    if (result.error?.code === "CB3002")
      failures.set(file, result.error.message);
    // Callers pass parameters by name, so their order means nothing.
    else
      contracts.set(
        file,
        result.error
          ? result
          : {
              ...result,
              params: result.params.toSorted((a, b) =>
                a.name < b.name ? -1 : 1,
              ),
            },
      );
  }
  return { ...state, contracts, failures };
});

const only = (
  contracts: ReadonlyMap<string, Contract>,
  other: ReadonlyMap<string, Contract>,
) => new Map([...contracts].filter(([file]) => other.has(file)));

// The report can be public, so it holds no values from queries. ClickHouse puts
// them in types, as in Enum8('a' = 1), and can compute the text of a type. Show
// one only if all of it is known. Decimals and times keep their arguments.
const knownType =
  /^(U?Int(8|16|32|64|128|256)|BFloat16|Float(32|64)|Decimal|Bool|String|UUID|IPv[46]|Date(32)?|DateTime(64)?|Interval(Nanosecond|Microsecond|Millisecond|Second|Minute|Hour|Day|Week|Month|Quarter|Year)|Nothing|Nullable|LowCardinality|Array|Map|Tuple)$/;
const describeType = ({ sql, ts }: { sql: string; ts: string }) => {
  const text = sql
    .replace(/\bDecimal\(\s*\d+\s*,\s*\d+\s*\)/g, "Decimal")
    .replace(
      /\b(DateTime(?:64)?)\(\s*(\d|'[\w/+-]+'|\d\s*,\s*'[\w/+-]+')\s*\)/g,
      (_, name: string) => name,
    );
  const words = text.split(/[(),\s]+/).filter(Boolean);
  // A space without a comma follows the name of a field.
  return words.every((word) => knownType.test(word)) && !/\w\s+\w/.test(text)
    ? sql + " (" + ts + ")"
    : words[0] + "(…)";
};

const describeError = (sql: string, error: NonNullable<Contract["error"]>) => {
  const at = error.span && range(sql, error.span).start;
  // Only ClickHouse's name for an error is safe to show. The rest can quote the
  // SQL, name its columns, or name the values that cause the error.
  const [reason] = /^[A-Z][A-Z\d_]+\b/.exec(error.message) ?? [];
  const text =
    error.code === "CB1001"
      ? "Syntax error"
      : error.code === "CB1002" || !reason
        ? "Clickbox does not support this query. Run clickbox check for details."
        : /^\w+(?: [\w.]+)?$/.test(error.message)
          ? reason
          : reason +
            " for some parameter values. Run clickbox check for details.";
  return (at ? at.line + ":" + at.column + " " : "") + text;
};

// The columns and aliases that a query names, and its tables. Its syntax tree
// tells them apart from keywords and values.
type Names = { columns: Set<string>; tables: Set<string> };
function addNames(tree: unknown, names: Names) {
  if (!tree || typeof tree !== "object") return;
  const { type, name, alias, name_parts } = tree as Record<string, unknown>;
  if (typeof alias === "string") names.columns.add(alias);
  if (type === "Identifier" && typeof name === "string") {
    names.columns.add(name);
    // ClickHouse leaves out the table of n.number.
    if (Array.isArray(name_parts))
      for (let i = 1; i < name_parts.length; i++)
        names.columns.add(name_parts.slice(i).join("."));
  }
  for (const child of Object.values(tree)) {
    if (type === "TableExpression" && child && typeof child === "object")
      for (const table of [child.alias, child.name])
        if (typeof table === "string") names.tables.add(table);
    addNames(child, names);
  }
}
// A join puts the name of its table before a column.
const isKnown = (name: string, { columns, tables }: Names) =>
  columns.has(name) ||
  [...tables].some(
    (t) => name.startsWith(t + ".") && columns.has(name.slice(t.length + 1)),
  );

function fieldChanges(before: Contract, after: Contract, names: Names) {
  const lines: string[] = [];
  for (const [key, label] of [
    ["params", "parameter"],
    ["row", "column"],
  ] as const) {
    // A parameter can decide the columns that are calculated from it.
    if (key === "row" && (before.dynamic || after.dynamic)) {
      if (before.dynamic !== after.dynamic)
        lines.push(
          "Its columns " +
            (after.dynamic ? "now" : "no longer") +
            " use a parameter, so they were not compared.",
        );
      continue;
    }
    const left = before[key] ?? [];
    const right = after[key] ?? [];
    for (const name of new Set([...left, ...right].map((f) => f.name))) {
      const a = left.find((f) => f.name === name);
      const b = right.find((f) => f.name === name);
      if (a?.sql === b?.sql) continue;
      const type = (f: typeof a) => (f ? describeType(f) : "absent");
      // Without an alias, ClickHouse names a column after its SQL, and some
      // functions take names from a string. Number the ones that are not known.
      const at = (b ? right.indexOf(b) : left.indexOf(a!)) + 1;
      const known = key === "params" || isKnown(name, names);
      const shown = known ? name : at;
      lines.push(label + " " + shown + " " + type(a) + " → " + type(b));
    }
  }
  return lines.length ? lines : ["The order of its columns changed."];
}

// What `readJob` finds in the files of a job.
const readFiles = (directory: string, name: string) =>
  readJob(directory, name).pipe(
    Effect.map(({ spec, sql, verify }) => ({ spec, sql, verify })),
  );

const jobOf = (
  name: string,
  definition: Effect.Success<ReturnType<typeof checkJob>>,
) => {
  const { source, destination, requires } = definition.spec;
  return { name, source, destination, requires, definition };
};

// The tables of a job, or why it cannot run once every migration is applied.
const usableJob = Effect.fn("CI.job")(function* (
  name: string,
  own: string,
  // The migrations directories of the base branch, the newest first.
  bases: readonly string[],
  steps: MigrationSteps,
  finished: ReadonlySet<string>,
) {
  if (!(yield* projectId(own)))
    return yield* Effect.fail(new Error("The project has no ID."));
  if (finished.has(name)) {
    let ran;
    for (const directory of bases) {
      const job = yield* Effect.result(readFiles(directory, name));
      if (job._tag === "Failure") continue;
      ran = job.success;
      break;
    }
    const mine = yield* readFiles(own, name);
    if (ran && !isDeepStrictEqual(ran, mine))
      return yield* Effect.fail(
        new Error(
          "The job changed after it finished. Create another job for other rows.",
        ),
      );
  }
  return jobOf(name, yield* checkJob(own, name, steps));
});

type Job = Effect.Success<ReturnType<typeof usableJob>>;

const described = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      name: Schema.String,
      type: Schema.String,
      default_type: Schema.String,
    }),
  ),
);

// Where the parts of INSERT INTO table (columns) SELECT are. Comments can be
// anywhere, and end the statement after its semicolon.
const insertParts = Effect.fn("CI.insertParts")(function* (sql: string) {
  const tokens = [...(yield* editorTokens(sql))];
  const text = (i: number) => tokens[i]?.text.toUpperCase();
  if (tokens.at(-1)?.text === ";") tokens.pop();
  let at = text(2) === "TABLE" ? 4 : 3;
  let columns: string[] | "all" | "unknown" = "all";
  if (text(at) === "(" && !["(", "SELECT", "WITH"].includes(text(at + 1)!)) {
    let depth = 0;
    const from = at + 1;
    do {
      if (text(at) === "(") depth++;
      if (text(at) === ")") depth--;
      at++;
    } while (depth && at < tokens.length);
    const list = tokens.slice(from, at - 1);
    columns = list.every((t, i) =>
      i % 2 ? t.text === "," : /^(\w+|`[^`\\]+`|"[^"\\]+")$/.test(t.text),
    )
      ? list.flatMap((t, i) =>
          i % 2 ? [] : [t.text.replace(/^[`"]|[`"]$/g, "")],
        )
      : "unknown";
  }
  return {
    columns,
    // Tokens count bytes.
    select: Buffer.from(sql)
      .subarray(tokens[at]?.begin ?? 0, tokens.at(-1)?.end)
      .toString(),
  };
});

// Whether an aggregate function has a parameter that is not a plain value, as
// in quantile(1 / {to:UInt64})(size).
function calculated(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  if ("parameters" in node) {
    const { parameters } = node as { parameters?: { children?: unknown[] } };
    if (
      parameters?.children?.some(
        (p) => (p as { type?: unknown }).type !== "Literal",
      )
    )
      return true;
  }
  return Object.values(node).some(calculated);
}

// Checks the SQL of a job on empty tables, without running its INSERT.
const describeJob = Effect.fn("CI.describeJob")(function* (
  { destination, definition }: Job,
  // A job that has run is only verified again.
  ran: boolean,
  // Collects what the embedded engine could not tell, also when this fails.
  unknown: string[],
) {
  const { sql, verify } = definition;
  const db = yield* AnalysisEngine;
  const invalid = (message: string) => Effect.fail(new Error(message));
  // DESCRIBE evaluates constants, so this SQL gets the same guard as any query.
  // A job may use what it refuses, such as url() or file().
  const guard = Effect.fn("CI.guard")(function* (file: string, query: string) {
    const parsed = yield* Effect.result(parseSql(query));
    if (parsed._tag === "Failure") {
      const { failure } = parsed;
      // Without a position, the SQL is valid but has no syntax tree to guard.
      if (
        failure._tag === "SqlSyntaxError" &&
        (failure.start || failure.length)
      )
        return yield* invalid(file + " is not valid: " + failure.message);
      unknown.push(file);
      return undefined;
    }
    const allowed = yield* Effect.result(
      Effect.try(() => inspectRead(parsed.success, {}, db.disabledFunctions)),
    );
    if (
      allowed._tag === "Success" &&
      // A job can use a dictionary that no migration creates, and the values in
      // it are not known here.
      !hasLookup(parsed.success)
    )
      return { file, query, tree: parsed.success };
    unknown.push(file);
    return undefined;
  });
  type Guarded = { file: string; query: string; tree: unknown };
  const describe = ({ file, query, tree }: Guarded) =>
    db
      .rows(
        "DESCRIBE TABLE (\n" + query + "\n)",
        /\{\s*from\s*:\s*Date\s*\}/.test(query)
          ? { from: "2024-01-01", to: "2024-01-02" }
          : { from: "0", to: "1" },
      )
      .pipe(
        Effect.flatMap(described),
        Effect.catch((error) => {
          if (
            "reason" in error &&
            error.reason &&
            // These bounds are not those of the job.
            !(error.reason === "PARAMETER_OUT_OF_BOUND" && calculated(tree))
          )
            return invalid(file + " is not valid: " + error.reason);
          unknown.push(file);
          return Effect.succeed(undefined);
        }),
      );
  // Guard both files first, so an error in one does not hide that the other
  // was not checked.
  const insert = ran ? undefined : yield* insertParts(sql);
  const read = insert && (yield* guard("backfill.sql", insert.select));
  // Reading a job already proved that this is one SELECT.
  const tokens = yield* editorTokens(verify);
  const end = tokens.findLast((t) => t.text !== ";")?.end;
  const verification = yield* guard(
    "verify.sql",
    Buffer.from(verify).subarray(0, end).toString(),
  );
  if (insert) {
    const columns =
      "ast" in definition
        ? (definition.ast.columns?.children.map((c) => c.name) ?? "all")
        : insert.columns;
    const selected = read && (yield* describe(read));
    const known = yield* db
      .rows("DESCRIBE TABLE `" + destination + "`", {})
      .pipe(Effect.flatMap(described));
    const takes = known.filter(
      (c) => !["MATERIALIZED", "ALIAS"].includes(c.default_type),
    );
    if (Array.isArray(columns))
      for (const [i, column] of columns.entries()) {
        const target = destination + "." + column;
        if (!known.some((c) => c.name === column))
          return yield* invalid(
            "backfill.sql writes to " + target + ", which does not exist.",
          );
        if (!takes.some((c) => c.name === column))
          return yield* invalid(
            "backfill.sql writes to " + target + ", which ClickHouse computes.",
          );
        if (columns.indexOf(column) !== i)
          return yield* invalid("backfill.sql writes to " + target + " twice.");
      }
    const written =
      columns === "unknown"
        ? undefined
        : columns === "all"
          ? takes.filter((c) => c.default_type !== "EPHEMERAL").length
          : columns.length;
    if (written === undefined)
      unknown.push("the columns that backfill.sql writes");
    if (selected && written !== undefined && selected.length !== written)
      return yield* invalid(
        "backfill.sql selects " +
          selected.length +
          " columns and writes " +
          written +
          ".",
      );
  }
  const checked = verification && (yield* describe(verification));
  const ok = checked?.find((row) => row.name === "ok");
  if (checked && !ok)
    return yield* invalid("verify.sql does not return a column named ok.");
  if (
    ok &&
    !/^(?:(?:Nullable|LowCardinality)\()*(?:Bool|U?Int\d|Float\d|Decimal)/.test(
      ok.type,
    )
  )
    return yield* invalid(
      "verify.sql returns ok as " + ok.type + ". Return true or 1.",
    );
});

// Whether a job with the tables of a view copies every older row, and not into
// earlier tables with the same names.
function covers(
  job: Job,
  // From when the job can have finished to the statement that adds the view.
  since: MigrationSteps,
  rows: ReturnType<typeof withRows> | undefined,
) {
  const tables = [job.source, job.destination];
  return !since.some((s, i) => {
    const got = rows?.get(s.path);
    // Rows that arrive after the job, and too early for the view.
    if (got?.copied.has(job.source) && got.job !== job.name) return true;
    if (i === since.length - 1) return false;
    return (
      got?.arrived.has(job.source) ||
      (s.kind === "dropTable" && tables.includes(s.target)) ||
      ((s.kind === "renameTable" || s.kind === "exchangeTables") &&
        (tables.includes(s.target) || tables.includes(s.to)))
    );
  });
}

const summarize = ([first, ...rest]: readonly (readonly [string, string])[]) =>
  first!.join(": ") + (rest.length ? " and " + rest.length + " more" : "");

// The tables that can hold rows before each pending statement runs, and those
// that get rows while it does or from the job it waits for. `tables` already
// reflects the applied statements. They only tell which views exist and which
// tables got rows after a job.
function withRows(
  tables: Iterable<string>,
  steps: MigrationSteps,
  pending: ReadonlySet<MigrationSteps[number]>,
  views: ReadonlyMap<string, ViewEdges>,
  // The first statement that waits for each job.
  finished: ReadonlyMap<MigrationSteps[number], Job>,
) {
  const filled = new Set(tables);
  const active = new Map<string, ViewEdges>();
  // Views that a pending statement dropped. Writers wait while migrations
  // deploy, so a replacement misses nothing unless a migration adds rows.
  let dropped: ViewEdges[] = [];
  // A view whose table a pending statement swapped, with the names that the
  // tables have now whose rows it passed on.
  const passed = new Map<string, ViewEdges>();
  // Jobs that ran, while both of their tables still hold the same rows.
  let copies: Job[] = [];
  // Views pass inserted rows on, also to other views.
  let live = false;
  const fill = (table: string, seen: Set<string>) => {
    if (seen.has(table)) return;
    seen.add(table);
    if (live) filled.add(table);
    for (const view of active.values())
      if (!view.refresh && view.source === table) fill(view.destination, seen);
  };
  return new Map(
    steps.map((step) => {
      const arrived = new Set<string>();
      live = pending.has(step);
      const job = finished.get(step);
      const copied = new Set<string>();
      if (job && filled.has(job.source)) fill(job.destination, copied);
      if (job) copies.push(job);
      // The job ran before this statement, which can be the replacement.
      dropped = dropped.filter((edge) => !copied.has(edge.source));
      const before = new Set(filled);
      const view = views.get(step.path);
      const old =
        active.get(step.target) ??
        dropped.find(
          (edge) =>
            edge.source === view?.source &&
            edge.destination === view?.destination,
        );
      // A new query for a view that already passes these rows on.
      const connected =
        !!view &&
        !!old &&
        !old.refresh &&
        old.source === view.source &&
        old.destination === view.destination;
      if (view) {
        active.set(step.target, view);
        // One replacement takes over from one view.
        dropped = dropped.filter((edge) => edge !== old);
        // Its schedule can run at any time.
        if (view.refresh && pending.has(step)) fill(view.destination, arrived);
      }
      if (step.kind === "dropView") {
        const edge = passed.get(step.target) ?? active.get(step.target);
        if (edge && !edge.refresh && pending.has(step)) dropped.push(edge);
        active.delete(step.target);
        passed.delete(step.target);
        // A table can get its name.
        if (pending.has(step)) filled.delete(step.target);
      }
      if (step.kind === "insert") {
        fill(step.target, arrived);
        // Rows inserted into a view go to its destination.
        const into = active.get(step.target);
        if (into) fill(into.destination, arrived);
      }
      // Creating a table that is already there changes nothing.
      if (step.kind === "dropTable" && pending.has(step))
        filled.delete(step.target);
      if (step.kind === "renameTable") {
        const now = (table: string) =>
          table === step.target ? step.to : table;
        const follow = (edge: ViewEdges) => ({
          ...edge,
          source: now(edge.source),
          destination: now(edge.destination),
        });
        for (const edges of [active, passed])
          for (const [name, edge] of edges) edges.set(name, follow(edge));
        dropped = dropped.map(follow);
        if (pending.has(step) && filled.delete(step.target))
          filled.add(step.to);
      }
      if (step.kind === "exchangeTables") {
        const { target, to } = step;
        const other = (table: string) =>
          table === target ? to : table === to ? target : table;
        const isCopy = (from: string, into: string) =>
          copies.some((j) => j.source === from && j.destination === into);
        // Views follow the names. The table that gets the name has other rows,
        // unless a job copied them there.
        const move = (edge: ViewEdges) => {
          const { source, destination } = edge;
          const [from, into] = [other(source), other(destination)];
          return {
            ...edge,
            source: isCopy(source, from) ? source : from,
            destination:
              isCopy(destination, into) || isCopy(source, into)
                ? destination
                : into,
          };
        };
        dropped = dropped.map(move);
        if (pending.has(step))
          for (const [name, edge] of active)
            passed.set(name, move(passed.get(name) ?? edge));
        if (pending.has(step) && filled.has(target) !== filled.has(to))
          for (const table of [target, to])
            if (!filled.delete(table)) filled.add(table);
      }
      copies = copies.filter(
        ({ source, destination }) =>
          ![source, destination].some(
            (table) =>
              arrived.has(table) ||
              (/^(dropTable|renameTable|exchangeTables)$/.test(step.kind) &&
                (step.target === table || ("to" in step && step.to === table))),
          ),
      );
      dropped = dropped.filter(
        ({ source, destination }) =>
          !arrived.has(source) &&
          !(
            step.kind === "dropTable" &&
            [source, destination].includes(step.target)
          ),
      );
      return [
        step.path,
        { before, arrived, copied, connected, job: job?.name },
      ];
    }),
  );
}

// The incremental views that read a table at the end of these statements.
function readers(
  table: string,
  steps: MigrationSteps,
  views: ReadonlyMap<string, ViewEdges>,
) {
  const active = new Map<string, string>();
  for (const step of steps) {
    const view = views.get(step.path);
    if (view && !view.refresh) active.set(step.target, view.source);
    if (step.kind === "dropView") active.delete(step.target);
    if (step.kind === "renameTable")
      for (const [name, source] of active)
        if (source === step.target) active.set(name, step.to);
  }
  return [...active].flatMap(([name, source]) =>
    source === table ? [name] : [],
  );
}

// The statement that first inserts rows into each table, before each statement
// and after all of them. A backfill only starts on an empty destination. When
// other jobs and scheduled views write is unknown.
function writers(steps: MigrationSteps, views: ReadonlyMap<string, ViewEdges>) {
  const active = new Map<string, ViewEdges>();
  let written = new Map<string, string>();
  const write = (table: string, by: string, seen = new Set<string>()) => {
    if (seen.has(table)) return;
    seen.add(table);
    if (!written.has(table)) written.set(table, by);
    for (const view of active.values())
      if (!view.refresh && view.source === table)
        write(view.destination, by, seen);
  };
  const before: ReadonlyMap<string, string>[] = [];
  for (const step of steps) {
    before.push(new Map(written));
    const view = views.get(step.path);
    if (view) active.set(step.target, view);
    if (step.kind === "insert") {
      write(step.target, step.path);
      // Rows inserted into a view go to its destination.
      const into = active.get(step.target);
      if (into) write(into.destination, step.path);
    }
    if (step.kind === "dropView") active.delete(step.target);
    if (step.kind === "dropTable" || step.kind === "dropView")
      written.delete(step.target);
    if (step.kind === "renameTable") {
      const now = (table: string) => (table === step.target ? step.to : table);
      written = new Map([...written].map(([table, by]) => [now(table), by]));
      for (const [name, edge] of active)
        active.set(name, {
          ...edge,
          source: now(edge.source),
          destination: now(edge.destination),
        });
    }
    // Views follow the names.
    if (step.kind === "exchangeTables") exchange(written, step.target, step.to);
  }
  return [...before, written];
}

// Offline analysis accepts some SQL that Clickbox does not deploy, such as
// replicated engines. It can still be reviewed. Views keep their own SQL,
// because replay changes when they refresh and who runs them.
const analyse = Effect.fn("CI.analyse")(function* (steps: MigrationSteps) {
  const deployable = yield* Effect.result(validateDeployment(steps));
  if (deployable._tag === "Success")
    return { views: deployable.success, refused: undefined };
  const reviewed = yield* Effect.result(
    adaptLocal(steps).pipe(
      Effect.flatMap(({ local }) => {
        const own = (...kinds: ("view" | "materialized view")[]) =>
          steps.map((s, i) => (creates(s, ...kinds) ? s : local[i]!));
        return validateDeployment(own("view", "materialized view")).pipe(
          Effect.catch(() => validateReplay(own("view"))),
        );
      }),
    ),
  );
  return {
    views: reviewed._tag === "Success" ? reviewed.success : undefined,
    refused: deployable.failure,
  };
});

export const collect = Effect.fn("CI.collect")(function* (
  target: Target,
  // Where the branch started, and its base branch now.
  { base, tip }: { base: string; tip: string },
  scratch: string,
  benchmarks?: string,
) {
  const report: Report = {
    version: 1,
    base,
    problems: [],
    reviews: [],
    schema: null,
    queries: { checked: 0, added: 0, removed: 0, changed: 0 },
    benchmarks: null,
    unchecked: [],
  };
  // One failing part must not hide what the others found.
  const attempt = <A, E, R>(
    part: string,
    effect: Effect.Effect<A, E, R>,
    invalid?: (error: InvalidMigration) => void,
  ) =>
    effect.pipe(
      Effect.map((value): A | undefined => value),
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          const error = Cause.squash(cause);
          if (invalid && error instanceof InvalidMigration) invalid(error);
          else
            report.unchecked.push({
              part,
              reason: error instanceof Error ? error.message : String(error),
              failed: true,
            });
          return undefined;
        }),
      ),
    );
  const managed = existsSync(target.migrations);
  const defined = (migrations: string) =>
    existsSync(migrations) || existsSync(resolve(migrations, "../schema"));
  const empty = () => {
    const directory = join(scratch, "empty", "migrations");
    mkdirSync(directory, { recursive: true });
    return directory;
  };

  const before = yield* attempt(
    "Comparison with the base commit",
    Effect.sync(() => {
      const { at, migrations, gone } = checkoutSql(
        target.root,
        target.migrations,
        base,
        scratch,
      );
      const root = at(target.root);
      mkdirSync(root, { recursive: true });
      return {
        ...target,
        root,
        // The first migration of a project starts from an empty database.
        migrations: defined(migrations) ? migrations : empty(),
        existed: defined(migrations),
        // Those can exist without migrations.
        external: migrations,
        gone: gone(),
        // Later configuration can name files that did not exist yet.
        patterns: target.patterns && {
          ...target.patterns,
          files: target.patterns.files?.filter((f) =>
            existsSync(resolve(root, f)),
          ),
        },
      };
    }),
  );
  // A branch can remove everything, but a wrong path must not look like that.
  if (!defined(target.migrations) && before && !before.existed)
    return yield* Effect.fail(
      new InputError(
        "Expected migrations in " +
          target.migrations +
          ", or saved definitions in a schema directory beside it.",
      ),
    );

  // What the migration check says about single statements, by path.
  const notes = new Map<string, string>();
  if (managed) {
    const { CLICKBOX_URL: _, ...env } = process.env;
    const parent = dirname(target.migrations);
    const copy = join(scratch, "check");
    // Replays the history and compares it with the saved schema. The check
    // keeps a cache beside the migrations, so it works on a copy.
    const check = yield* attempt(
      "Migrations",
      Effect.suspend(() => {
        const name = basename(target.migrations);
        for (const part of [name, "schema", "external", "backfills"])
          if (existsSync(join(parent, part)))
            cpSync(join(parent, part), join(copy, part), {
              recursive: true,
              dereference: true,
            });
        return executeCommand({
          argv: ["migrate", "check", join(copy, name), "--json"],
          cwd: target.root,
          env,
        });
      }),
    );
    if (check?.exitCode)
      report.problems.push({
        kind: "migration",
        subject: display(target.root, target.migrations),
        message: "does not pass clickbox migrate check.",
        details: [
          String(JSON.parse(check.stdout).error).replaceAll(copy, parent),
        ],
      });
    else if (check)
      for (const { path, reason } of JSON.parse(check.stdout).warnings ?? [])
        notes.set(path, [notes.get(path) ?? [], reason].flat().join(" "));
  }

  // A schema can be compared without its queries.
  const files = yield* attempt(
    "Queries",
    Effect.sync(() => queries(target, benchmarks)),
  );
  const after = yield* attempt(
    "Schema",
    inspectSide(
      defined(target.migrations) ? target : { ...target, migrations: empty() },
      files ?? new Map(),
    ),
    (error) => {
      // The migration check has already reported this.
      if (!report.problems.some((p) => p.kind === "migration"))
        report.problems.push({
          kind: "migration",
          subject: error.path,
          message: "is not valid.",
          details: [error.reason],
        });
      report.unchecked.push({
        part: "Queries",
        reason: "The schema is not valid.",
        failed: false,
      });
    },
  );
  if (after?.failures.size)
    report.unchecked.push({
      part: "Queries",
      reason: summarize([...after.failures]),
      failed: true,
    });
  const oldFiles =
    before &&
    files &&
    (yield* attempt(
      "Queries of the base commit",
      Effect.sync(() =>
        followMoves(
          // Not the empty directory, which has no seed/ or schema/ beside it.
          queries({ ...before, migrations: before.external }, benchmarks),
          files,
          before.gone,
        ),
      ),
    ));
  const previous =
    before &&
    after &&
    (yield* attempt(
      "Comparison with the base commit",
      inspectSide(before, oldFiles ?? new Map()),
      () =>
        report.unchecked.push({
          part: "Comparison with the base commit",
          reason: "The schema of the base commit is not valid.",
          failed: false,
        }),
    ));
  if (previous?.failures.size)
    report.unchecked.push({
      part: "Queries of the base commit",
      reason: summarize([...previous.failures]),
      // A branch can still remove or replace a query that breaks the engine.
      failed: [...previous.failures.keys()].some(
        (file) => files?.get(file) === oldFiles?.get(file),
      ),
    });

  if (after && files) {
    report.queries.checked = after.contracts.size;
    for (const [file, { error }] of after.contracts) {
      if (!error) continue;
      const old = previous?.contracts.get(file)?.error;
      const same =
        old?.message === error.message &&
        files.get(file) === oldFiles?.get(file);
      report.problems.push({
        kind: "query",
        subject: file,
        message: "is not valid.",
        details: [describeError(files.get(file)!, error)],
        ...(same ? { existing: true } : {}),
      } satisfies Finding);
    }
  }
  if (previous && after) {
    const impact = compare(
      "history",
      { ...previous, contracts: only(previous.contracts, after.contracts) },
      { ...after, contracts: only(after.contracts, previous.contracts) },
    );
    report.schema = impact.objects.map(({ name, status }) => ({
      name,
      status,
    }));
    // An indeterminate query calculates columns from its parameters.
    const changed = impact.contracts.filter(
      (c) =>
        c.status === "changed" ||
        (c.status === "indeterminate" && !isDeepStrictEqual(c.before, c.after)),
    );
    report.queries.changed = changed.length;
    if (files && oldFiles) {
      report.queries.added = [...files.keys()].filter(
        (file) => !oldFiles.has(file),
      ).length;
      report.queries.removed = [...oldFiles.keys()].filter(
        (file) => !files.has(file),
      ).length;
    }
    const columns = [...previous.tables, ...after.tables].flatMap((t) =>
      t.columns.map(([name]) => name),
    );
    for (const c of changed) {
      const names = { columns: new Set(columns), tables: new Set<string>() };
      for (const side of [oldFiles, files])
        addNames(yield* parseSql(side!.get(c.file)!), names);
      report.reviews.push({
        kind: "contract",
        subject: c.file,
        message: "has different types. Check the code that calls it.",
        details: fieldChanges(c.before, c.after, names),
      });
    }
    for (const view of impact.views) {
      const review = view.after?.review.filter(
        (line) => !view.before?.review.includes(line),
      );
      if (review?.length)
        report.reviews.push({
          kind: "view",
          subject: view.name,
          message: "writes types that differ from its destination.",
          details: review,
        });
    }
    if (impact.limitations.length)
      report.reviews.push({
        kind: "view",
        subject: "materialized views",
        message: "could not all be checked. Review these by hand.",
        details: impact.limitations,
      });
  }

  // This compares files, so it also works when a schema is not valid.
  const history =
    before &&
    (yield* attempt("Migration history", readHistory(before.migrations)));
  const applied = history && digests(history);
  // Jobs that ran, because a migration on the base branch waited for them. It
  // can have reached that branch after this one started.
  const finished = new Set(
    [...(history?.values() ?? [])].flatMap((found) =>
      (found ?? []).flatMap((s) => (s.requires ? [s.requires] : [])),
    ),
  );
  const bases = before ? [before.migrations] : [];
  // Migrations that reached the base branch after this one started, such as
  // those of an earlier pull request that this one builds on.
  const landed = new Set<string>();
  // And those that this branch does not have yet.
  const newer = new Set<string>();
  let current = history;
  if (before && applied) {
    const own = yield* attempt(
      "Migration history",
      readHistory(target.migrations).pipe(Effect.map(digests)),
    );
    const now =
      tip === base
        ? history
        : yield* attempt(
            "Migration order",
            Effect.suspend(() => {
              const directory = join(scratch, "tip");
              mkdirSync(directory);
              const { migrations } = checkoutSql(
                target.root,
                target.migrations,
                tip,
                directory,
              );
              bases.push(migrations);
              return readHistory(migrations);
            }),
          );
    current = now ?? history;
    for (const found of now?.values() ?? [])
      for (const step of found ?? [])
        if (step.requires) finished.add(step.requires);
    const latest = now && digests(now);
    for (const [name, digest] of own ?? [])
      if (
        digest !== undefined &&
        applied.get(name) === undefined &&
        latest?.get(name) === digest
      )
        landed.add(name);
    for (const [name, found] of now ?? [])
      if (own && !applied.has(name) && !own.has(name))
        if (found) newer.add(name);
    for (const fault of own
      ? historyFaults(applied, own, latest ?? applied)
      : [])
      report.problems.push({
        kind: "history",
        subject: fault.migration,
        message: fault.message,
      });
  }

  // Invalid SQL is already a problem of the migration check.
  const invalid = () => {};
  const mine = managed
    ? yield* attempt("Migration review", load(target.migrations), invalid)
    : undefined;
  if (!managed)
    report.unchecked.push({
      part: "Migration review",
      reason:
        "There are no migrations, so data loss, rewrites and backfills are unknown.",
      failed: false,
    });
  if (mine && applied) {
    const migration = (s: MigrationSteps[number]) => s.path.split("/")[0]!;
    const alone = yield* analyse(mine);
    // The migrations and jobs once this branch is merged. Those that it does
    // not have yet run between its own ones.
    const directory = bases[1]
      ? yield* attempt(
          "Changes on the base branch",
          Effect.sync(() =>
            mergeProject(
              {
                base: before!.external,
                own: target.migrations,
                tip: bases[1]!,
              },
              join(scratch, "merged"),
            ),
          ),
        )
      : undefined;
    const merged = directory
      ? yield* attempt(
          "Changes on the base branch",
          Effect.gen(function* () {
            const steps = yield* load(directory);
            const { views, refused } = yield* analyse(steps);
            if (!views && refused) return yield* Effect.fail(refused);
            const { tables } = yield* inspectSide(
              { ...target, root: dirname(directory), migrations: directory },
              new Map(),
            );
            return { directory, steps, views, refused, tables };
          }),
          (error) =>
            report.unchecked.push({
              part: "Changes on the base branch",
              reason:
                "Its migrations do not fit together with those of this branch. Update the branch. " +
                error.message,
              failed: false,
            }),
        )
      : undefined;
    const {
      directory: reviewed,
      steps,
      views,
      refused: invalidStep,
      tables,
    } = merged ?? {
      directory: target.migrations,
      steps: mine,
      ...alone,
      tables: after?.tables,
    };
    const deployed = new Set([
      // No database can have run one that cannot be read.
      ...[...applied].flatMap(([n, digest]) => (digest ? [n] : [])),
      ...landed,
      ...newer,
    ]);
    const pending = steps.filter((s) => !deployed.has(migration(s)));
    const adoption = yield* Effect.result(adoptionSteps(pending));
    const refused =
      invalidStep ??
      (adoption._tag === "Failure" ? adoption.failure : undefined);
    const failing = report.problems.some((p) => p.kind === "migration");
    if (!views && !report.problems.some((p) => p.kind === "migration"))
      report.unchecked.push({
        part: "Migration review",
        reason: refused?.message ?? "The migrations could not be analysed.",
        failed: true,
      });
    const idOf = (directory: string) =>
      projectId(directory).pipe(Effect.orElseSucceed(() => undefined));
    const own = yield* idOf(directory ?? target.migrations);
    const started = yield* idOf(before!.migrations);
    // The base branch can have got its ID after this branch started.
    const id = started ?? (bases[1] ? yield* idOf(bases[1]) : undefined);
    // The first format had no ID, and still deploys without one.
    const needsId = (s: MigrationSteps[number]) =>
      s.path.includes("/migration.sql") || s.path.includes("#");
    const old = [...current!.values()].flatMap((found) => found ?? []);
    // Whatever else is there, the readable ones were deployed.
    const legacy = !id && old.length > 0 && !old.some(needsId);
    // Something else deploys a project that Clickbox could not deploy before,
    // so more of the same is no mistake there.
    const analysed =
      (!id && !legacy && applied.size + deployed.size > 0) ||
      (yield* Effect.result(validateDeployment(old)))._tag === "Failure";
    if (refused && !failing) {
      if (analysed)
        report.unchecked.push({
          part: "Deployment",
          reason:
            "Clickbox could not deploy the base branch either. " +
            refused.message,
          failed: false,
        });
      else
        report.problems.push({
          kind: "migration",
          subject:
            refused instanceof InvalidMigration ? refused.path : "migrations",
          message: "cannot be deployed by Clickbox.",
          details: [refused.message],
        });
    }
    if (id && own !== id)
      report.problems.push({
        kind: "history",
        subject: ".clickbox.json",
        message:
          (!started
            ? "The project ID is not the one on the base branch"
            : "The project ID was " + (own ? "changed" : "removed")) +
          ". Clickbox finds what a database already ran by this ID. Restore the file from the base branch.",
      });
    else if (legacy && own)
      report.problems.push({
        kind: "history",
        subject: ".clickbox.json",
        message:
          "This adds a project ID to migrations that were deployed without one. Clickbox would no longer find what a database already ran. Remove the file and keep the older format.",
      });
    else if (!own && mine.some(needsId)) {
      if (analysed)
        report.unchecked.push({
          part: "Deployment",
          reason: "The project has no ID, so Clickbox cannot deploy it.",
          failed: false,
        });
      else
        report.problems.push({
          kind: "migration",
          subject: ".clickbox.json",
          message:
            "is missing, so Clickbox cannot deploy these migrations. " +
            (legacy
              ? "Projects without a project ID need one statement in each file, named like 001_name.sql."
              : "Commit the file that migrate generate writes."),
        });
    }
    // Migrations never create external tables, so a new definition of one
    // describes a table that can already hold rows.
    const external = yield* attempt(
      "Migration review",
      externalSteps(reviewed),
      invalid,
    );
    type Step = MigrationSteps[number];
    // What a database has before it deploys this branch. Deploying refuses to
    // create anything over it, even if an earlier statement moves it away.
    const managed = new Set<string>();
    for (const step of steps) {
      if (pending.includes(step)) continue;
      if (creates(step)) managed.add(step.target);
      if (/^(drop(Table|View|Dictionary)|renameTable)$/.test(step.kind))
        managed.delete(step.target);
      if (step.kind === "renameTable") managed.add(step.to);
    }
    const baseline = new Set<Step>(
      adoption._tag === "Success" ? adoption.success : [],
    );
    const theirs = yield* Effect.result(
      externalSteps(bases[1] ?? before!.external),
    );
    const foreign = new Set(
      theirs._tag === "Success" ? theirs.success.map((s) => s.target) : [],
    );
    for (const step of pending) {
      if (baseline.has(step) && managed.has(step.target)) {
        report.problems.push({
          kind: "migration",
          subject: migration(step),
          message:
            "adopts " +
            step.target +
            ", which earlier migrations already manage. Deploying refuses this. Remove it from this migration.",
        });
        continue;
      }
      const name =
        creates(step) ||
        step.kind === "dropTable" ||
        step.kind === "dropView" ||
        step.kind === "dropDictionary"
          ? step.target
          : step.kind === "renameTable"
            ? step.to
            : undefined;
      if (
        name &&
        foreign.has(name) &&
        !managed.has(name) &&
        // As the first migration, migrate adopt records what is there.
        !(baseline.has(step) && migration(step) === migration(steps[0]!)) &&
        foreign.delete(name)
      )
        report.reviews.push({
          kind: "deploy",
          subject: name,
          message:
            "is a table in external/ on the base branch, which something else manages. Deploying is refused if it exists.",
        });
    }
    // The schema right before a statement, or after all of them, with the
    // external tables beside these migrations.
    const states = new Map<
      string,
      { root: string; tables: Snapshot } | undefined
    >([
      [
        reviewed,
        tables && {
          root: merged ? dirname(merged.directory) : target.root,
          tables,
        },
      ],
    ]);
    const stateBefore = Effect.fn("CI.stateBefore")(function* (
      step?: Step,
      beside = reviewed,
    ) {
      const key = beside + (step ? "\0" + step.path : "");
      if (states.has(key)) return states.get(key);
      const root = join(scratch, "before", String(states.size));
      const migrations = join(root, "migrations");
      mkdirSync(migrations, { recursive: true });
      const files = Map.groupBy(steps.slice(0, steps.indexOf(step!)), (s) =>
        s.path.replace(/#\d+$/, ""),
      );
      for (const [name, statements] of files) {
        const file = join(migrations, name);
        mkdirSync(dirname(file), { recursive: true });
        let text = "";
        for (const { sql } of statements) {
          // A comment can follow the semicolon.
          const ends = (yield* editorTokens(sql)).at(-1)?.text === ";";
          text += sql + (ends ? "\n" : "\n;\n");
        }
        writeFileSync(file, text);
      }
      const external = resolve(beside, "../external");
      if (existsSync(external))
        cpSync(external, join(root, "external"), {
          recursive: true,
          dereference: true,
        });
      const side = yield* Effect.result(
        inspectSide({ ...target, root, migrations }, new Map()),
      );
      const state =
        side._tag === "Success"
          ? { root, tables: side.success.tables }
          : undefined;
      states.set(key, state);
      return state;
    });
    const written = views && writers(steps, views);
    // Jobs that the base branch has too. One that changed cannot have run there,
    // because a changed job does not resume.
    const older = new Set<string>();
    for (const base of bases)
      for (const file of globSync("*/backfill.json", {
        cwd: resolve(base, "../backfills"),
      })) {
        const name = dirname(file);
        const [theirs, ours] = yield* Effect.all([
          Effect.result(readFiles(base, name)),
          Effect.result(readFiles(reviewed, name)),
        ]);
        if (
          theirs._tag === "Success" &&
          ours._tag === "Success" &&
          isDeepStrictEqual(theirs.success, ours.success)
        )
          older.add(name);
      }
    // The first statement that waits for a job, or the end.
    const gateOf = (name: string) => {
      const gate = steps.findIndex((s) => s.requires === name);
      return gate < 0 ? steps.length : gate;
    };
    // Where this branch starts, if a job can run there.
    const firstRun = ({ name, requires }: Job) =>
      Math.min(
        Math.max(
          steps.indexOf(pending[0]!),
          steps.findLastIndex((s) => migration(s) === requires) + 1,
        ),
        gateOf(name),
      );
    // Jobs whose first run can be over, or can no longer start. Only the
    // database knows, so they are neither recommended nor a problem.
    const unsure = new Set<string>();
    const explained = new Set<string>();
    const explain = (name: string) => {
      if (explained.has(name)) return;
      explained.add(name);
      report.unchecked.push({
        part: "Backfill job " + name,
        reason:
          "Whether it has already run, or still can, depends on the database. Run clickbox backfill status " +
          name +
          " against it.",
        failed: false,
      });
    };
    const firstWait = (name: string) =>
      pending.find((s) => s.requires === name);
    // Deploying verifies a job again when its tables changed since it last did.
    // It cannot do that once the same migration has swapped one of them.
    const changed = (job: Job, from: Step, to: Step) =>
      !swappedBefore(steps, to, job) &&
      steps
        .slice(steps.indexOf(from), steps.indexOf(to))
        .some(
          (s) =>
            s.kind !== "insert" &&
            [job.source, job.destination].some(
              (table) =>
                table === s.target ||
                (s.kind === "renameTable" && table === s.to),
            ),
        );
    // A branch that cannot be merged yet has the jobs it started with. The
    // newest come first.
    const jobBases =
      directory && !merged ? bases.slice(0, 1) : bases.toReversed();
    // Whether a job works on the schema before a statement, and still fits a run
    // before an earlier one.
    const checkSchema = Effect.fn("CI.checkSchema")(function* (
      job: Job,
      // A job that has run is only verified again.
      ran: boolean,
      wait?: Step,
      first = wait,
      beside = reviewed,
    ) {
      const { name } = job;
      const state = yield* stateBefore(wait, beside);
      const original =
        first !== wait ? yield* stateBefore(first, beside) : undefined;
      if (!state || (first !== wait && !original)) {
        // An invalid schema is already a problem of its own.
        if (wait)
          report.unchecked.push({
            part: "Backfill job " + name,
            reason:
              "The schema before " + wait.path + " could not be replayed.",
            failed: false,
          });
        return;
      }
      const revision = yield* checkPlan(job.definition, state.tables);
      if (
        original &&
        revision !== (yield* checkPlan(job.definition, original.tables))
      )
        return yield* Effect.fail(
          new Error(
            "The type of its range column or the partition key changes after it runs. Make that change after the last statement that waits for it.",
          ),
        );
      const unknown: string[] = [];
      yield* describeJob(job, ran, unknown).pipe(
        Effect.provideContext(yield* engineFor(state.root)),
        Effect.ensuring(
          Effect.sync(() => {
            if (unknown.length)
              report.unchecked.push({
                part: "Backfill job " + name,
                reason:
                  "The embedded engine cannot check " + unknown.join(" or "),
                failed: false,
              });
          }),
        ),
      );
    });
    // Why the destination of a job is not empty when it runs.
    const seededBy = (job: Job) => {
      const by = written?.[gateOf(job.name)]?.get(job.destination);
      return by
        ? new Error(
            by +
              " writes to " +
              job.destination +
              " before this job can run. A backfill needs an empty destination.",
          )
        : undefined;
    };
    // Whether a run from before this branch would still count.
    const canHaveRun = Effect.fn("CI.canHaveRun")(function* (
      job: Job,
      wait?: Step,
    ) {
      const start = pending[0];
      const tables = [job.source, job.destination];
      const deployed = steps.filter((s) => !pending.includes(s));
      // It cannot start before the migration that it requires.
      const possible = written?.slice(
        deployed.findLastIndex((s) => migration(s) === job.requires) + 1,
        deployed.length + 1,
      );
      if (
        !older.has(job.name) ||
        possible?.every((rows) => rows.has(job.destination)) ||
        (job.requires &&
          !deployed.some((s) => migration(s) === job.requires)) ||
        steps
          .slice(steps.indexOf(start!), gateOf(job.name))
          .some(
            (s) =>
              (s.kind === "dropTable" && tables.includes(s.target)) ||
              ((s.kind === "renameTable" || s.kind === "exchangeTables") &&
                (tables.includes(s.target) || tables.includes(s.to))),
          )
      )
        return false;
      const listed = report.unchecked.length;
      const accepted = yield* Effect.result(
        Effect.gen(function* () {
          yield* checkSchema(job, false, start);
          if (wait) yield* checkSchema(job, true, wait, start);
        }),
      );
      report.unchecked.length = listed;
      return accepted._tag === "Success";
    });
    const check = Effect.fn("CI.check")(function* (name: string, wait?: Step) {
      const job = yield* usableJob(name, reviewed, jobBases, steps, finished);
      const ran = finished.has(name);
      if (ran && !wait) return job;
      const last =
        ran &&
        wait &&
        steps
          .slice(0, steps.indexOf(wait))
          .findLast((s) => s.requires === name);
      if (last && !changed(job, last, wait)) return job;
      const again = ran || wait !== firstWait(name);
      const first = wait && steps.find((s) => s.requires === name);
      const works = yield* Effect.result(checkSchema(job, again, wait, first));
      const by = again ? undefined : seededBy(job);
      if (works._tag === "Success" && !by) return job;
      if (!again && (yield* canHaveRun(job, wait))) {
        unsure.add(name);
        return job;
      }
      return yield* Effect.fail(works._tag === "Failure" ? works.failure : by!);
    });
    const results = new Map<
      string,
      Result.Result<Effect.Success<ReturnType<typeof check>>, unknown>
    >();
    // Where the job runs.
    const usable = Effect.fn("CI.usable")(function* (name: string) {
      const result =
        results.get(name) ??
        (yield* Effect.result(check(name, firstWait(name))));
      results.set(name, result);
      return result;
    });
    const jobs: Job[] = [];
    for (const file of globSync("*/backfill.json", {
      cwd: resolve(reviewed, "../backfills"),
    }).sort()) {
      const job = yield* usable(dirname(file));
      // The backfill commands explain what is wrong with any other.
      if (job._tag === "Success") jobs.push(job.success);
    }
    // Deploying stops at a migration whose backfill cannot run. It checks the
    // job again at each statement that waits.
    const refusedWaits = new Set<string>();
    const waits = new Map<
      string,
      { step: Step; result: Effect.Success<ReturnType<typeof usable>> }
    >();
    for (const step of pending) {
      const name = step.requires;
      if (!name) continue;
      const last = waits.get(name);
      let result = last?.result ?? (yield* usable(name));
      if (unsure.has(name)) explain(name);
      if (
        last &&
        result._tag === "Success" &&
        changed(result.success, last.step, step)
      )
        result = yield* Effect.result(check(name, step));
      waits.set(name, { step, result });
      if (result._tag === "Success" || refusedWaits.has(migration(step)))
        continue;
      refusedWaits.add(migration(step));
      report.problems.push({
        kind: "migration",
        subject: migration(step),
        message: "waits for the backfill job " + name + ", which cannot run.",
        details: [
          result.failure instanceof Error
            ? result.failure.message
            : String(result.failure),
        ],
      });
    }
    // Databases that ran the base branch are past these. A new one still runs the
    // job, so a change to it must work there.
    const passed = new Set<string>();
    for (const step of steps) {
      const name = step.requires;
      if (!name || pending.includes(step) || passed.has(name)) continue;
      passed.add(name);
      const [theirs, mine] = yield* Effect.all([
        Effect.result(readFiles(jobBases[0]!, name)),
        Effect.result(readFiles(reviewed, name)),
      ]);
      if (
        theirs._tag === "Failure" ||
        (mine._tag === "Success" &&
          isDeepStrictEqual(theirs.success, mine.success))
      )
        continue;
      let failing = step;
      const works = Effect.fn("CI.passed")(function* (
        directory: string,
        beside: string,
      ) {
        failing = step;
        const job = jobOf(name, yield* checkJob(directory, name, steps));
        yield* checkSchema(job, false, step, step, beside);
        const by = seededBy(job);
        if (by) return yield* Effect.fail(by);
        // Each later one verifies it again if its tables changed.
        let last = step;
        for (const next of steps) {
          if (next.requires !== name || pending.includes(next)) continue;
          failing = next;
          if (changed(job, last, next))
            yield* checkSchema(job, true, next, step, beside);
          last = next;
        }
      });
      const listed = report.unchecked.length;
      const old = jobBases[0]!;
      const before = yield* Effect.result(works(old, old));
      report.unchecked.length = listed;
      if (before._tag === "Failure") continue;
      const after = yield* Effect.result(works(reviewed, reviewed));
      if (after._tag === "Success") continue;
      const subject = migration(failing);
      // Removing the definition of an external table does not remove the table.
      const still = report.unchecked.length;
      if ((yield* Effect.result(works(reviewed, old)))._tag === "Success")
        continue;
      report.unchecked.length = still;
      report.problems.push({
        kind: "migration",
        subject,
        message:
          "waited for the backfill job " +
          name +
          ", which cannot run with the changes on this branch. A new database could never run this migration. Restore backfills/" +
          name +
          " from the base branch.",
        details: [
          after.failure instanceof Error
            ? after.failure.message
            : String(after.failure),
        ],
      });
    }
    // Also known when the base commit has a migration that cannot be read.
    const existing = new Set<string>();
    for (const step of steps) {
      if (pending.includes(step)) continue;
      if (step.kind === "create") existing.add(step.target);
      if (step.kind === "dropTable") existing.delete(step.target);
      if (step.kind === "renameTable" && existing.delete(step.target))
        existing.add(step.to);
    }
    const filled =
      external && views
        ? withRows(
            // An adopted table can already hold rows.
            [...existing, ...[...external, ...baseline].map((s) => s.target)],
            steps,
            new Set(pending),
            views,
            new Map(
              jobs.flatMap((job) => {
                const step = steps.find((s) => s.requires === job.name);
                return step ? [[step, job] as const] : [];
              }),
            ),
          )
        : undefined;
    for (const r of rebuildsIn(steps))
      if (pending.includes(r.create))
        report.reviews.push({
          kind: "deploy",
          subject: r.table,
          message: `is rebuilt. If it holds rows, migrate apply stops before the swap. Then pause writes, copy the rows with clickbox rebuild run ${r.table} --ingestion-paused, and keep writes paused until migrate apply --confirm has swapped the tables.`,
        });
    // Jobs that this branch needs to run.
    const needed = new Set(
      jobs.filter((j) => !older.has(j.name) || firstWait(j.name)),
    );
    for (const step of views ? pending : []) {
      const change = classify(step, views);
      const { warnings: reviewed, backfill } = review(step, views!);
      const note = notes.get(step.path);
      const warnings = note ? [note, ...reviewed] : reviewed;
      const columns = [change, ...(change.actions ?? [])].flatMap((c) =>
        "column" in c && (c === change || c.dataImpact !== "none")
          ? [c.column]
          : [],
      );
      if (warnings.length || change.approval)
        report.reviews.push({
          kind:
            change.dataImpact === "destructive"
              ? "data-loss"
              : change.dataImpact === "rewrite"
                ? "rewrite"
                : "deploy",
          subject:
            change.target + (columns.length ? "." + columns.join(", ") : ""),
          message:
            warnings.join(" ") || "Deploying this needs explicit approval.",
        });
      // A table that this branch creates has no older rows.
      if (
        backfill &&
        // An adopted view was there before.
        !baseline.has(step) &&
        !filled?.get(step.path)?.connected &&
        (filled?.get(step.path)?.before.has(backfill.source) ?? true)
      ) {
        const { source, destination } = backfill;
        const at = steps.indexOf(step) + 1;
        const candidates = jobs.filter(
          (j) =>
            // A job runs once.
            !finished.has(j.name) &&
            j.source === source &&
            j.destination === destination &&
            covers(j, steps.slice(gateOf(j.name), at), filled),
        );
        const job = candidates.find(
          (j) =>
            !unsure.has(j.name) &&
            // One from the base branch can have run before this branch.
            (!older.has(j.name) ||
              covers(j, steps.slice(firstRun(j), at), filled)),
        );
        if (!job && candidates.length) {
          for (const { name } of candidates) explain(name);
          continue;
        }
        if (job) needed.add(job);
        const effect =
          "only processes new rows. Rows already in " +
          source +
          " do not reach " +
          destination;
        report.reviews.push(
          job
            ? {
                kind: "deploy",
                subject: step.target,
                message:
                  effect + " until you run the backfill job " + job.name + ".",
              }
            : {
                kind: "backfill",
                subject: step.target,
                message: effect + ". No usable backfill job copies them.",
              },
        );
      }
    }
    for (const { name, destination, definition } of views ? needed : []) {
      const { spec } = definition;
      if (
        finished.has(name) ||
        unsure.has(name) ||
        !("concurrency" in spec) ||
        (spec.concurrency ?? 1) === 1
      )
        continue;
      const by = readers(destination, steps.slice(0, gateOf(name)), views!);
      if (by.length)
        report.reviews.push({
          kind: "deploy",
          subject: "backfills/" + name,
          message:
            "copies batches in parallel, but the view " +
            by[0] +
            " reads " +
            destination +
            ". Run it with --concurrency 1.",
        });
    }
  }
  return report;
});
