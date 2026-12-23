import { catalog } from "@clickbox/analyzer/catalog";
import { probeTables } from "@clickbox/analyzer/performance";
import { bindEnums } from "@clickbox/analyzer/query";
import { engineFor, openProject, Projects } from "@clickbox/analyzer/project";
import { parseSql } from "@clickbox/core/parser";
import { platform } from "@clickbox/core/platform";
import { checkDesired } from "@clickbox/migrations/generate";
import { load } from "@clickbox/migrations/source";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { existsSync, globSync, realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { run as trial, type Report } from "../bench/engine.ts";
import { leastMs, median, share, verdict } from "../bench/report.ts";
import { snapshot, workload, type Workload } from "../bench/workload.ts";
import type { Options } from "../config.ts";
import { display, type project } from "../discovery.ts";
import type { TableInfo, Usage } from "./log.ts";
import { percent } from "./report.ts";

// Our own numbers. They only decide what is worth a trial.
const minRuns = 20;
const minShare = 0.5;
/** An index cannot skip much of a table with fewer. */
const minGranules = 10;
const mostCandidates = 3;
/** The share of slower runs that makes a small slowdown count. */
const slowerRuns = 0.7;

export type Benchmark = {
  name: string;
  params: Record<string, unknown>;
  /** Whether it runs the file that the suggestion is for. */
  own: boolean;
  /** What the new index kept, or null if the plan does not use it. */
  granules: { selected: number; total: number } | null;
  rows: Change;
  ms: Change;
  /** Metrics that got clearly worse, such as `memory`. */
  worse: string[];
  /** Whether it returned different rows with the index. */
  changed: boolean;
};
type Change = { before: number; after: number };
export type Suggestion = {
  /** `unknown` when Clickbox cannot tell. `message` gives the reason. */
  result: "index" | "none" | "unknown";
  message: string;
  table: string | null;
  /** For the table's definition, as in `INDEX a_bloom a TYPE …`. */
  index: string | null;
  /** For a new migration. */
  migration: string | null;
  trial: {
    version: string;
    samples: { table: string; file: string; rows: number }[];
    benchmarks: Benchmark[];
    /** Rows per second into the table. Null without enough inserts. */
    inserts: Change | null;
    /** Bytes on disk of all tables. */
    storage: Change;
  } | null;
};

type Node = {
  type?: unknown;
  name?: unknown;
  final?: unknown;
  arguments?: { children?: unknown[] };
  where?: unknown;
  prewhere?: unknown;
};
const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null;
function* nodes(value: unknown): Generator<Node> {
  if (!isNode(value)) return;
  yield value;
  for (const child of Object.values(value)) yield* nodes(child);
}

/** The only table that a query reads, if it reads one and joins nothing. */
export function onlyTable(tree: unknown) {
  const all = [...nodes(tree)];
  const count = (type: string) => all.filter((n) => n.type === type);
  const tables = count("TableIdentifier");
  if (
    count("SelectQuery").length !== 1 ||
    count("TableExpression").length !== 1 ||
    tables.length !== 1 ||
    all.some((n) => n.final === true)
  )
    return undefined;
  const name = String(tables[0]!.name);
  return /^[A-Za-z_]\w*$/.test(name) ? name : undefined;
}

export type Candidate = { column: string; type: "bloom_filter" | "minmax" };
const simple =
  /^(?:String|Bool|FixedString\(\d+\)|U?Int\d+|Float\d+|Date|DateTime(?:64)?(?:\(.*\))?|Enum\d*\(.*\)|UUID|IPv[46])$/s;
// ClickHouse has no bloom_filter for these.
const ordered = /^(?:Date32|Decimal\(.*\))$/;
const inner = (type: string): string => {
  const [, child] = /^(?:Nullable|LowCardinality)\((.*)\)$/s.exec(type) ?? [];
  return child === undefined ? type : inner(child);
};
/** Filters that every row has to pass and that an index could help. */
export function candidates(
  tree: unknown,
  types: ReadonlyMap<string, { type: string }>,
  served: ReadonlySet<string> = new Set(),
): Candidate[] {
  const select = [...nodes(tree)].find((n) => n.type === "SelectQuery");
  const conditions = (value: unknown): Node[] =>
    !isNode(value)
      ? []
      : value.type === "Function" && value.name === "and"
        ? (value.arguments?.children ?? []).flatMap(conditions)
        : [value];
  const found = new Map<string, Candidate>();
  for (const { type, name, arguments: args } of [
    ...conditions(select?.prewhere),
    ...conditions(select?.where),
  ]) {
    if (type !== "Function") continue;
    const sides = args?.children ?? [];
    const range = /^(?:less|greater)(?:OrEquals)?$/.test(String(name));
    if (!range && !["equals", "in", "has"].includes(String(name))) continue;
    const at = sides.findIndex((s) => isNode(s) && s.type === "Identifier");
    // Only the first side of these is what they search.
    if (at < 0 || (at > 0 && !range && name !== "equals")) continue;
    const others = sides.filter((_, i) => i !== at);
    if (others.some((s) => [...nodes(s)].some((n) => n.type === "Identifier")))
      continue;
    const column = String((sides[at] as Node).name)
      .split(".")
      .at(-1)!;
    const declared = types.get(column)?.type;
    if (declared === undefined || !/^[A-Za-z_]\w*$/.test(column)) continue;
    const element = /^Array\((.*)\)$/s.exec(declared)?.[1];
    if ((name === "has") !== (element !== undefined)) continue;
    // ClickHouse has no bloom_filter for these arrays either.
    if (element?.startsWith("Nullable(")) continue;
    const compared = inner(element ?? declared);
    if (!simple.test(compared) && !(range && ordered.test(compared))) continue;
    const candidate: Candidate = {
      column,
      type: range ? "minmax" : "bloom_filter",
    };
    found.set(column + " " + candidate.type, candidate);
  }
  // What the keys can serve comes last. The trial shows what an index adds.
  return [...found.values()]
    .toSorted((a, b) => +served.has(a.column) - +served.has(b.column))
    .slice(0, mostCandidates);
}

/** What decides which data a query reads. The formatting does not matter. */
export const layout = Effect.fn("Suggest.layout")(function* (ddl: string) {
  const { columns_list: list, storage } = (yield* parseSql(ddl)) as {
    columns_list?: {
      columns?: unknown;
      indices?: unknown;
      projections?: unknown;
    };
    storage?: Record<string, unknown>;
  };
  const key = storage?.["order_by"];
  const setting = [...nodes(storage?.["settings"])]
    .flatMap((n) => (n as { changes?: unknown[] }).changes ?? [])
    .find((c) => isNode(c) && c.name === "index_granularity") as
    | { value?: { value?: unknown } }
    | undefined;
  // The rows of a granule, with the default of ClickHouse.
  const granularity = Number(setting?.value?.value ?? 8192);
  return {
    granularity,
    /** Columns that the keys use, so that they can serve a filter. */
    served: new Set(
      [key, storage?.["primary_key"], storage?.["partition_by"]]
        .flatMap((part) => [...nodes(part)])
        .filter((n) => n.type === "Identifier")
        .map((n) => String(n.name)),
    ),
    /** What decides which index a column can have. */
    columns: new Map(
      [...nodes(list?.columns)]
        .filter((n) => n.type === "ColumnDeclaration")
        .map((n) => {
          const { data_type: type, default_specifier: kind } = n as {
            data_type?: unknown;
            default_specifier?: unknown;
          };
          return [String(n.name), JSON.stringify([type, kind === "ALIAS"])];
        }),
    ),
    names: [...nodes(list?.indices)]
      .filter((n) => n.type === "IndexDeclaration")
      .map((n) => String(n.name)),
    parts: [
      ["sorting key", key],
      ["primary key", storage?.["primary_key"] ?? key],
      ["partition key", storage?.["partition_by"]],
      ["indexes", list?.indices],
      ["projections", list?.projections],
      ["index_granularity", granularity],
    ].map(([name, part]) => [name as string, JSON.stringify(part)] as const),
  };
});
/** What differs first between two definitions of a table, as ClickHouse prints them. */
export const difference = Effect.fn("Suggest.difference")(function* (
  one: string,
  two: string,
) {
  const [a, b] = yield* Effect.all([layout(one), layout(two)]);
  const part = a.parts.find(([, part], i) => part !== b.parts[i]![1])?.[0];
  const column = [...a.columns.keys(), ...b.columns.keys()].find(
    (c) => a.columns.get(c) !== b.columns.get(c),
  );
  return part ?? (column && `${column} column`);
});

/** What a table's index kept, from the text of `EXPLAIN indexes = 1`. */
export function granules(plan: string, table: string, index: string) {
  const kept = { selected: 0, total: 0 };
  // Another table can have an index with the same name.
  let read = false;
  let named = false;
  for (const text of plan.split("\n")) {
    // Newer servers draw a tree in front of each step.
    const line = text.replace(/^[\s│├└─]+/, "");
    if (line.startsWith("ReadFrom")) read = line.endsWith(`.${table})`);
    if (/^(?:Name: |ReadFrom)/.test(line)) named = line === "Name: " + index;
    const [, selected, total] = /^Granules: (\d+)\/(\d+)$/.exec(line) ?? [];
    if (!read || !named || total === undefined) continue;
    // A query can read the table more than once.
    kept.selected += Number(selected);
    kept.total += Number(total);
  }
  return kept.total ? kept : null;
}

/** A query as the application sends it, for values written for the file. */
export const asSent = Effect.fn("Suggest.asSent")(
  function* (sql: string) {
    const tree = yield* parseSql(sql);
    return yield* Effect.try(() => bindEnums(sql, tree));
  },
  // An application cannot import this one either.
  (effect, sql) => Effect.catch(effect, () => Effect.succeed(sql)),
);

const number = (value: number) => value.toLocaleString("en-US");

/** The trial of one index, and whether it helped the file. */
export function judge(
  report: Report,
  work: Workload,
  file: string,
  table: string,
  index: string,
  options: Options,
) {
  const directions = report.cases.map(
    (c) => verdict(c.baseline, c.candidate, options.thresholds).directions,
  );
  const benchmarks = report.cases.map((c, i): Benchmark => {
    const change = (key: "rows" | "ms") => ({
      before: median(c.baseline.map((s) => s[key])),
      after: median(c.candidate.map((s) => s[key])),
    });
    return {
      name: c.name,
      params: work.tests[i]!.params,
      own: same(work.tests[i]!.file, file),
      granules: granules(c.plans.candidate, table, index),
      rows: change("rows"),
      ms: change("ms"),
      worse: Object.entries(directions[i]!).flatMap(([key, direction]) =>
        direction === "Regression" ? [key] : [],
      ),
      changed: c.changed,
    };
  });
  // The times of a fast query vary by more than an index changes them, so the
  // median alone can go up by chance. Both sides of a run follow each other.
  const slower = ({ i, ms }: Benchmark & { i: number }) => {
    const more = ms.after - ms.before;
    const limit = ms.before * share(options.thresholds?.duration);
    if (more >= Math.max(leastMs, limit)) return true;
    const { baseline, candidate } = report.cases[i]!;
    const worse = baseline.filter((s, run) => candidate[run]!.ms > s.ms);
    return more > 0 && worse.length >= slowerRuns * baseline.length;
  };
  const own = benchmarks.flatMap((b, i) => (b.own ? [{ ...b, i }] : []));
  // Fewer rows can have another cause, so the plan has to show the index too.
  const helped = own.filter(
    ({ granules: kept, i }) =>
      kept !== null &&
      kept.selected < kept.total &&
      directions[i]!.rows === "Improvement",
  );
  const load = report.loads.find((l) => l.table === table);
  return {
    helps:
      helped.length > 0 &&
      // A slowdown also counts below the threshold of `clickbox bench`.
      own.every((b) => !b.changed && !slower(b)),
    changed: own.some((b) => b.changed),
    sampled: load?.count ?? 0,
    // A file can have fewer rows than the benchmark asks for.
    samples: work.fixtures.map((f, i) => ({
      table: f.table,
      file: f.file ?? "",
      rows: report.loads[i]!.count,
    })),
    benchmarks,
    inserts:
      load?.baseline.length && load.candidate.length
        ? { before: median(load.baseline), after: median(load.candidate) }
        : null,
    storage: { before: report.sizes.baseline, after: report.sizes.candidate },
  };
}
const real = (file: string) => (existsSync(file) ? realpathSync(file) : file);
const same = (one: string, two: string) => real(one) === real(two);

type Input = {
  target: ReturnType<typeof project>;
  /** The absolute path of the query, and its text. */
  file: string;
  sql: string;
  benchmarks: Options | undefined;
  /** What the log has for the text that the file has now. */
  usage: Usage | undefined;
  since: string;
  database: string;
  /** Asks the server for the definition of a table. */
  describe: (
    table: string,
  ) => Effect.Effect<TableInfo | "another server" | undefined, Error, never>;
};

export const suggest = Effect.fn("Insights.suggest")(function* ({
  target,
  file,
  sql,
  benchmarks: options = {},
  usage,
  since,
  database,
  describe,
}: Input) {
  let table: string | null = null;
  const answer = (
    result: "none" | "unknown",
    message: string,
    tried: Suggestion["trial"] = null,
  ): Suggestion => ({
    result,
    message,
    table,
    index: null,
    migration: null,
    trial: tried,
  });
  // Commands can run in another directory than the project's, so name it.
  const from = (path: string) => {
    // A name such as -history would be an option.
    const shown = display(process.cwd(), path).replace(/^-/, "./-");
    return /^[\w./-]+$/.test(shown)
      ? shown
      : "'" + shown.replaceAll("'", "'\\''") + "'";
  };
  const migrations = from(target.migrations);
  const inProject =
    target.root === process.cwd() &&
    (!target.config || basename(target.config) === "tsconfig.json")
      ? ""
      : ` -p ${from(target.config ?? target.root)}`;
  const started = usage ? usage.runs - usage.refused : 0;
  if (!usage || started < minRuns)
    return answer(
      "unknown",
      `The current version of this file ran ${number(started)} ${started === 1 ? "time" : "times"} in the last ${since}. Clickbox needs ${minRuns} runs. Try a longer --since.`,
    );

  const tree = yield* parseSql(sql).pipe(
    Effect.catch(() => Effect.succeed(undefined)),
  );
  table = onlyTable(tree) ?? null;
  if (table === null)
    return answer(
      "unknown",
      "Clickbox can only judge a query that reads one table, without a join, a subquery or FINAL.",
    );
  const name = table;

  const info = yield* describe(name);
  if (info === "another server")
    return answer(
      "unknown",
      "Another server than the one whose log was read answered, so the size of the table and the runs do not compare. Try again, or set CLICKBOX_URL to the address of one server.",
    );
  if (!info)
    return answer(
      "unknown",
      `This account cannot see the definition of the table ${name}. If it exists, ask an administrator to run\n  GRANT SHOW COLUMNS ON ${/^[A-Za-z_]\w*$/.test(database) ? database : "`" + database.replace(/[\\`]/g, "\\$&") + "`"}.* TO <account>`,
    );
  if (!info.engine.endsWith("MergeTree") || info.rows === null)
    return answer(
      "unknown",
      `${name} is a ${info.engine} table on the server, and Clickbox can only judge a MergeTree table.`,
    );
  // A definition that Clickbox cannot read stops at the comparison below.
  const { granularity } = yield* layout(info.ddl).pipe(
    Effect.catch(() => Effect.succeed({ granularity: 8192 })),
  );
  const minRows = minGranules * granularity;
  if (info.rows < minRows)
    return answer(
      "none",
      `${name} has ${number(info.rows)} rows on the server. An index cannot save much on a table with fewer than ${number(minRows)} (${minGranules} granules).`,
    );
  const share = usage.readRows / started / info.rows;
  if (share < minShare)
    return answer(
      "none",
      `One run reads ${percent(usage.readRows / started, info.rows)} of ${name} on average. Clickbox only looks for an index from ${minShare * 100}%.`,
    );

  // The same choice as `clickbox bench`.
  const desired = resolve(dirname(target.migrations), "schema");
  // A migrations directory named schema has no saved schema beside it.
  const saved = desired !== resolve(target.migrations) && existsSync(desired);
  // Not "offline", which can read another schema from CLICKBOX_SCHEMA.
  const mode = saved ? "desired" : "history";
  const local = yield* Effect.gen(function* () {
    yield* openProject(
      target.root,
      target.config ?? resolve(target.root, "tsconfig.json"),
      target.migrations,
      mode,
    );
    const engine = yield* engineFor(target.root);
    return yield* Effect.gen(function* () {
      return {
        ddl: (yield* probeTables).find((t) => t.name === name)?.ddl,
        columns: (yield* catalog).get(name),
      };
    }).pipe(Effect.provideContext(engine));
  }).pipe(
    Effect.provide(Layer.merge(platform, Projects.layer)),
    orElse(undefined),
  );
  if (!local)
    return answer(
      "unknown",
      `Clickbox could not load your schema. Run \`npx clickbox check${inProject}\` to see why.`,
    );
  const { ddl, columns } = local;
  if (!ddl || !columns)
    return answer(
      "unknown",
      `Your project has no MergeTree table ${name}, so there is nothing to try an index on.`,
    );
  const differs = yield* difference(ddl, info.ddl).pipe(
    Effect.catch(() => Effect.succeed("definition")),
  );
  if (differs)
    return answer(
      "unknown",
      `The ${differs} of ${name} on the server ${differs.endsWith("s") ? "differ" : "differs"} from your project, so a trial would say nothing about the server. Deploy your migrations, or run \`npx clickbox schema diff ${migrations}\`.`,
    );
  // Otherwise the migration for the index would hold other changes too, and
  // some of them cannot be generated.
  const alone =
    !saved ||
    (yield* load(target.migrations).pipe(
      Effect.flatMap((history) =>
        checkDesired(target.migrations, history, false),
      ),
      Effect.scoped,
      Effect.provide(platform),
      orElse(false),
    ));
  if (!alone)
    return answer(
      "unknown",
      `Your saved schema does not match your migrations, so a migration for an index would hold other changes too. Run \`npx clickbox migrate check ${migrations}\` to see what differs.`,
    );
  const { names, served } = yield* layout(ddl);
  const possible = candidates(tree, columns, served);
  if (!possible.length)
    return answer(
      "unknown",
      "Clickbox only tries an index for a column that is compared with a value: with =, IN or has(), or with a range such as >=. This query has no such filter that it can use.",
    );

  const directory = saved ? desired : target.migrations;
  const tried = yield* Effect.gen(function* () {
    const own = resolve(target.root, options.directory ?? "benchmarks");
    if (!globSync("**/*.bench.ts", { cwd: own }).length)
      return { missing: "benchmark" as const };
    // Benchmarks are code of the project, and need no access to the server. The
    // address does not come back, because values can also be read later.
    delete process.env.CLICKBOX_URL;
    const loaded = yield* workload(own);
    // Read each value once, so that the output shows what the trial used.
    const work = {
      ...loaded,
      tests: loaded.tests.map((t) => ({ ...t, params: { ...t.params } })),
    };
    const tests = work.tests.filter((test) => same(test.file, file));
    if (!tests.length) return { missing: "benchmark" as const };
    const unchecked = tests.find((test) => test.results === "ignore");
    if (unchecked) return { unchecked: unchecked.name };
    if (!work.fixtures.some((f) => f.table === name))
      return { missing: "sample data" as const };
    console.error(
      `Clickbox: Trying ${possible.length === 1 ? "an index" : possible.length + " indexes"} on your sample data in a temporary ClickHouse server.`,
    );
    const project = snapshot(target.root, directory, work.tests);
    const base = {
      ...project,
      queries: yield* Effect.forEach(project.queries, (query) =>
        query === undefined ? Effect.succeed(query) : asSent(query),
      ),
      label: "without the index",
    };
    const results = [];
    const failed: string[] = [];
    for (const { column, type } of possible) {
      let index = `${column}_${type === "minmax" ? "minmax" : "bloom"}`;
      while (names.includes(index)) index += "_2";
      const definition = `INDEX ${index} ${column} TYPE ${type} GRANULARITY 1`;
      const migration = `ALTER TABLE ${name} ADD ${definition};`;
      const report = yield* trial(
        work,
        { ...base, label: "with the index", ddl: [...base.ddl, migration] },
        base,
        options.iterations ?? 10,
        options.warmup ?? 2,
      ).pipe(orElse(undefined));
      // One index that fails does not say anything about the others.
      if (!report) {
        failed.push(definition);
        continue;
      }
      results.push({
        ...judge(report, work, file, name, index, options),
        version: report.version,
        column,
        definition,
        migration,
      });
    }
    return { results, failed };
  }).pipe(orElse(undefined));
  const all = (definitions: string[]) =>
    definitions.map((d) => `\`${d}\``).join(", ");
  if (!tried || tried.results?.length === 0)
    return answer(
      "unknown",
      `The trial${tried?.failed ? " of " + all(tried.failed) : ""} did not finish. It needs Docker and benchmarks that work. Run \`npx clickbox bench${inProject}\` to see why.`,
    );
  if ("missing" in tried)
    return answer(
      "unknown",
      tried.missing === "benchmark"
        ? "No benchmark runs this file, so Clickbox cannot try an index. Add one with typical values: https://clickbox.dev/docs/benchmarks/"
        : `Your benchmarks have no sample data for ${name}, so Clickbox cannot try an index. Add a fixture: https://clickbox.dev/docs/benchmarks/`,
    );
  if ("unchecked" in tried)
    return answer(
      "unknown",
      `The benchmark "${tried.unchecked}" has \`results: "ignore"\`, so Clickbox cannot check that the query returns the same rows with an index.`,
    );
  const { results, failed } = tried;
  const rows = (r: (typeof results)[number]) =>
    r.benchmarks.reduce((sum, b) => sum + (b.own ? b.rows.after : 0), 0);
  const [best] = results.toSorted(
    (a, b) => Number(b.helps) - Number(a.helps) || rows(a) - rows(b),
  );
  const r = best!;
  const shown = {
    version: r.version,
    samples: r.samples.map((s) => ({
      ...s,
      file: s.file && display(target.root, s.file),
    })),
    benchmarks: r.benchmarks,
    inserts: r.inserts,
    storage: r.storage,
  };
  if (r.sampled < minRows)
    return answer(
      "unknown",
      `Your sample data has ${number(r.sampled)} rows for ${name}. Use at least ${number(minRows)}, or an index has nothing to skip.`,
      shown,
    );
  if (!r.helps && !r.changed && failed.length)
    return answer(
      "unknown",
      `The trial of ${all(failed)} did not finish, and no other index made this query read clearly fewer rows without making it slower.`,
      shown,
    );
  if (!r.helps)
    return answer(
      r.changed ? "unknown" : "none",
      r.changed
        ? `The query returned different rows with the index than without it, so its times do not compare. Check whether its result depends on the order of the rows.${failed.length ? ` The trial of ${all(failed)} did not finish.` : ""}`
        : `Clickbox tried ${all(results.map((x) => x.definition))}. On your sample data, none made this query read clearly fewer rows without making it slower.`,
      shown,
    );
  const label = `${name}_${r.column}_index`.toLowerCase();
  return {
    result: "index",
    message: [
      `An index on ${name}.${r.column} made this query read fewer rows on your sample data.`,
      saved
        ? `To add it, put this line in the columns of ${name} in ${from(desired)}/. Then run \`npx clickbox migrate generate ${label} ${migrations}\`.\n  ${r.definition}`
        : `To add it, run \`npx clickbox migrate create ${label} ${migrations}\` and put this in the file it creates.\n  ${r.migration}`,
      "The index covers only rows that are inserted or merged after that. Clickbox does not accept MATERIALIZE INDEX in a migration, because it reads the whole table. To index the stored rows too, run it yourself once the migration is applied. It does not change the table's definition, so it causes no drift.",
    ].join("\n\n"),
    table: name,
    index: r.definition,
    migration: r.migration,
    trial: shown,
  } satisfies Suggestion;
});

// The reason can hold SQL, so it is not printed.
const orElse =
  <B>(value: B) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.catchCause((cause): Effect.Effect<A | B> =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.succeed(value),
      ),
    );
