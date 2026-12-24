import {
  DefinitionName,
  DefinitionText,
  definitionText,
  unmarked,
} from "@clickbox/core/exact";
import { Database } from "@clickbox/core";
import { parseSql } from "@clickbox/core/parser";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  boundAttempt,
  checkMigrations,
  checkOtherRuns,
  insertFailed,
  insertOutcome,
  isBound,
  running,
  serverException,
  startAttempt,
  stoppedBy,
} from "./attempt.ts";
import { eventsFor, safely, unfinished, withFiles } from "./backfill.ts";
import { verified } from "./backfill/planner.ts";
import {
  checkPath,
  openWrites,
  reduceBatches,
  writePath,
  type Detail,
} from "./backfill/progress.ts";
import {
  emptyIdentity,
  preflight,
  tableIdentity,
  tableUuid,
} from "./deploy.ts";
import {
  backfillTable,
  ExactJournals,
  jobJournal,
  JournalName,
  MigrationJournal,
  recordsTables,
} from "./journal.ts";
import {
  afterRebuild,
  jobLabel,
  migrationOf,
  rebuildJob,
  rebuildOf,
  rebuildsIn,
  widening,
  type Rebuild,
  singleSteps,
} from "./model.ts";
import {
  DivergentHistory,
  newAttempts,
  plan,
  rejectedGrant,
  withoutRejections,
  type Event,
} from "./plan.ts";
import { computedOnInsert, rehearse } from "./rehearsal.ts";
import { checkReplicas } from "./replicas.ts";
import { drift, fault, hash, recordedIdentities } from "./schema.ts";
import { load, projectId, type MigrationSteps } from "./source.ts";
import { validateDeployment } from "./validate.ts";

// Rows of one insert into a table without partitions.
const batchRows = 10_000_000n;
const maxBatches = 1000n;

const quote = (name: string) =>
  "`" + unmarked(name.replaceAll("\\", "\\\\").replaceAll("`", "\\`")) + "`";
const literal = (text: string) =>
  "'" + text.replaceAll("\\", "\\\\").replaceAll("'", "\\'") + "'";
const read = Effect.fn("Rebuild.read")(function* <
  const F extends Schema.Struct.Fields,
>(fields: F, sql: string, params: Record<string, string> = {}) {
  const db = yield* Database;
  return yield* Schema.decodeUnknownEffect(Schema.Array(Schema.Struct(fields)))(
    yield* db.rows(sql, params),
  );
});

type Column = { name: string; type: string; kind: string; value: string };
export const inspect = Effect.fn("Rebuild.inspect")(function* (table: string) {
  const [found] = yield* read(
    {
      uuid: Schema.String,
      rows: Schema.NullOr(Schema.String),
      partitionKey: DefinitionText,
      sortingKey: DefinitionText,
      policy: Schema.String,
      views: Schema.Array(Schema.String),
    },
    `SELECT toString(uuid) AS uuid, toString(total_rows) AS rows, ${definitionText("partition_key")} AS partitionKey, ${definitionText("sorting_key")} AS sortingKey, storage_policy AS policy, dependencies_table AS views FROM system.tables WHERE database=currentDatabase() AND name={table:String}`,
    { table },
  );
  if (!found) return undefined;
  const columns = yield* read(
    {
      name: DefinitionName,
      type: DefinitionText,
      kind: Schema.String,
      value: DefinitionText,
    },
    `SELECT ${definitionText("c.name")} AS name, ${definitionText("c.type")} AS type, default_kind AS kind, ${definitionText("default_expression")} AS value FROM system.columns AS c WHERE database=currentDatabase() AND table={table:String} ORDER BY position`,
    { table },
  );
  return {
    ...found,
    name: table,
    // Whether it can have rows. This number ignores row policies and counts
    // deleted rows. Without it, assume that it has some.
    empty: found.rows === "0",
    // Then these names no longer mean what ClickHouse stored.
    shadowed: columns.some((c) => /^_partition_(id|value)$/.test(c.name)),
    columns: columns.filter(
      (c) => c.kind !== "ALIAS" && c.kind !== "EPHEMERAL",
    ),
  };
});
type Table = NonNullable<Effect.Success<ReturnType<typeof inspect>>>;

// What changes when somebody writes to a table. Every insert gives a partition a
// higher block number, and a merge does not. Mutations and lightweight updates
// are listed on their own. Parts that the user may not see look like a table with
// fewer rows, so compare them with the number that the table has.
const readContent = Effect.fn("Rebuild.readContent")(function* (table: string) {
  const parts = yield* read(
    {
      id: Schema.String,
      block: Schema.String,
      rows: Schema.String,
      bytes: Schema.String,
    },
    "SELECT partition_id AS id, toString(max(max_block_number)) AS block, toString(sum(p.rows)) AS rows, toString(sum(bytes_on_disk)) AS bytes FROM system.parts AS p WHERE active AND database=currentDatabase() AND table={table:String} GROUP BY partition_id HAVING sum(p.rows) > 0 ORDER BY partition_id",
    { table },
  );
  const [mutations] = yield* read(
    { last: Schema.String, running: Schema.String },
    "SELECT toString(max(arrayMax(block_numbers.number))) AS last, toString(countIf(NOT is_done)) AS running FROM system.mutations WHERE database=currentDatabase() AND table={table:String}",
    { table },
  );
  const [total] = yield* read(
    { rows: Schema.String },
    "SELECT toString(total_rows) AS rows FROM system.tables WHERE database=currentDatabase() AND name={table:String}",
    { table },
  );
  const sum = (field: "rows" | "bytes") =>
    parts.reduce((n, p) => n + BigInt(p[field]), 0n);
  if (sum("rows").toString() !== (total?.rows ?? "0")) return undefined;
  return {
    digest: hash([parts.map((p) => [p.id, p.block]), mutations!.last]),
    partitions: parts.filter((p) => !p.id.startsWith("patch-")),
    patched: parts.some((p) => p.id.startsWith("patch-")),
    mutating: mutations!.running !== "0",
    rows: sum("rows"),
    bytes: sum("bytes"),
  };
});
const contentOf = Effect.fn("Rebuild.content")(function* (table: string) {
  const unreadable = fault(
    table,
    "Cannot read the parts of this table. Grant SELECT on system.parts and system.mutations, and drop row policies on system.parts. If something writes to the table all the time, try again.",
  );
  // A write or a merge can come between the two numbers.
  for (let tries = 1; tries <= 10; tries++) {
    if (tries > 1) yield* Effect.sleep("100 millis");
    const content = yield* readContent(table).pipe(
      Effect.mapError(() => unreadable),
    );
    if (content) return content;
  }
  return yield* unreadable;
});

// The first column of the sorting key, if ranges of it are easy to compute.
export const rangeColumn = ({
  sortingKey,
  columns,
}: Pick<Table, "sortingKey" | "columns">) => {
  const first = sortingKey
    .split(",")[0]!
    .trim()
    .replace(/^`(.*)`$/, "$1");
  const column = columns.find((c) => c.name === first);
  if (!column) return undefined;
  const name = quote(first);
  if (/^U?Int(8|16|32|64)$/.test(column.type))
    return { name, number: name, bound: (n: bigint) => String(n) };
  if (column.type === "Date")
    return {
      name,
      number: `toUInt16(${name})`,
      bound: (n: bigint) => `toDate(${n})`,
    };
  if (/^DateTime(\(|$)/.test(column.type))
    return {
      name,
      number: `toUnixTimestamp(${name})`,
      bound: (n: bigint) => `toDateTime(${n})`,
    };
  return undefined;
};

// partitionId() wants the parts of a key, and ClickHouse writes several as one
// tuple. `tuple()` means no partitions.
const selected = Schema.decodeUnknownOption(
  Schema.Struct({
    list_of_selects: Schema.Struct({
      children: Schema.Tuple([
        Schema.Struct({
          select: Schema.Struct({
            children: Schema.Tuple([
              Schema.Struct({
                type: Schema.String,
                name: Schema.optional(Schema.String),
                arguments: Schema.optional(
                  Schema.Struct({
                    children: Schema.optional(Schema.Array(Schema.Unknown)),
                  }),
                ),
              }),
            ]),
          }),
        }),
      ]),
    }),
  }),
);
export const partitionParts = Effect.fn("Rebuild.partitionParts")(function* (
  key: string,
) {
  if (!key) return [];
  const ast = yield* Effect.option(parseSql("SELECT " + key));
  const query = selected(Option.getOrUndefined(ast));
  if (query._tag === "None")
    return yield* fault("PARTITION BY " + key, "Cannot read this key.");
  const [part] = query.value.list_of_selects.children[0].select.children;
  return part.type === "Function" && part.name === "tuple"
    ? (part.arguments?.children ?? []).map(
        (_, i) => `tupleElement(${key}, ${i + 1})`,
      )
    : [key];
});

// A type with a time that takes the time zone of the server.
const unzoned = (type: string) =>
  /\bDateTime(?![\w(])|\bDateTime64\(\d+\)/.test(type);

// Whether a copied row can go to another partition than the one that holds it. A
// partition key such as toYYYYMM(ts) depends on the time zone of the server if ts
// has none, and nothing moves the rows when that changes.
const movesRows = Effect.fn("Rebuild.movesRows")(function* (
  source: Table,
  parts: readonly string[],
) {
  // A loaded table keeps the time zone of the session that created it, and a
  // cast takes the one of the server. So every account gets the same answer.
  const columns = source.columns.map((c) =>
    unzoned(c.type)
      ? `CAST(${quote(c.name)}, ${literal(c.type)}) AS ${quote(c.name)}`
      : quote(c.name),
  );
  // No condition, because ClickHouse would answer it from the stored values.
  // NULL counts as different, which is slower and never wrong.
  const [row] = yield* read(
    { moved: Schema.Literals([0, 1]) },
    `SELECT toUInt8(max(ifNull(_partition_value != tuple(${parts.join(", ")}), 1))) AS moved FROM (SELECT _partition_value, ${columns.join(", ")} FROM ${source.name}) SETTINGS ${allRows}, ${storedSettings}`,
  );
  return row!.moved === 1;
});

// Conditions that cover every row exactly once, for the source and for the new
// table. They depend only on what is stored, so a later run finds the same ones.
const split = Effect.fn("Rebuild.split")(function* (
  source: Table,
  // Of the new table.
  partitionKey: string,
  content: Effect.Success<ReturnType<typeof contentOf>>,
) {
  const key = source.partitionKey;
  const parts = yield* partitionParts(key);
  const moved =
    parts.length > 0 && (source.shadowed || (yield* movesRows(source, parts)));
  if (parts.length && !moved) {
    const id =
      partitionKey === key
        ? "_partition_id"
        : `partitionId(${parts.join(", ")})`;
    return content.partitions.map((p) => ({
      source: `_partition_id = ${literal(p.id)}`,
      target: `${id} = ${literal(p.id)}`,
    }));
  }
  const all = [{ source: "1", target: "1" }];
  const column = rangeColumn(source);
  if (content.rows <= batchRows || !column) return all;
  // ClickHouse skips whole partitions by the stored value of the key, so a
  // condition on its columns would miss rows.
  if (moved && key.includes(column.name.slice(1, -1))) return all;
  const [range] = yield* read(
    { rows: Schema.String, low: Schema.String, high: Schema.String },
    `SELECT toString(count()) AS rows, toString(min(${column.number})) AS low, toString(max(${column.number})) AS high FROM ${source.name} SETTINGS ${allRows}`,
  );
  // Without the deleted rows, which a merge can remove at any time.
  const wanted = (BigInt(range!.rows) + batchRows - 1n) / batchRows;
  const low = BigInt(range!.low);
  const width = BigInt(range!.high) - low + 1n;
  const limit = wanted < maxBatches ? wanted : maxBatches;
  const count = width < limit ? width : limit;
  if (count < 2n) return all;
  const at = (i: bigint) => column.bound(low + (width * i) / count);
  // The first and the last one have no outer bound, so no row is left out.
  return Array.from({ length: Number(count) }, (_, i) => {
    const n = BigInt(i);
    const where = [
      ...(n ? [`${column.name} >= ${at(n)}`] : []),
      ...(n + 1n < count ? [`${column.name} < ${at(n + 1n)}`] : []),
    ].join(" AND ");
    return { source: where, target: where };
  });
});

// Why the new table cannot take the rows. Validation compared the names already,
// but a row policy on system.columns can hide a column of both tables, and then
// neither the copy nor its check would have it.
const misfit = (r: Rebuild, source: Table, target: Table) => {
  const seen = new Set(source.columns.map((c) => c.name));
  const hidden = r.copy.copy?.columns.find((name) => !seen.has(name));
  if (hidden)
    return `Cannot see column ${hidden} of ${source.name}. Grant SHOW COLUMNS on the table, and check the row policies on system.columns.`;
  const other = new Map(target.columns.map((c) => [c.name, c]));
  const changed = source.columns.find((c) => {
    const to = other.get(c.name);
    return (
      !to ||
      to.kind !== c.kind ||
      (to.type !== c.type && !widening(c.type, to.type))
    );
  });
  return changed || other.size !== source.columns.length
    ? `${source.name} and ${target.name} must have the same columns${changed ? ", and " + changed.name + " is different" : ""}.`
    : undefined;
};

// A skip index can hold days from before the time zone changed. A batch and its
// check would then miss the same rows. Every row is read anyway.
// The other two would refuse a read of the whole table.
const allRows =
  "use_skip_indexes = 0, force_primary_key = 0, force_index_by_date = 0";

// These keep values and rows that ClickHouse would otherwise compute again,
// refuse or leave out as duplicates.
const valueSettings =
  "insert_allow_materialized_columns = 1, max_partitions_per_insert_block = 0, insert_deduplicate = 0";
const copySettings = `${valueSettings}, ${allRows}`;
// Part of the digest of every copy. Do not change it, also not when the copy gets
// other settings. A copy that an older version has started could not continue.
const digestSettings = `${valueSettings}, use_skip_indexes = 0`;

// The statement names its table, so an insert that arrives late could write to
// the next copy. ClickHouse picks the target before it evaluates the condition
// (e2e/insert-target.e2e.test.ts), so the insert fails unless it writes to the
// table with this UUID. It also fails if the account cannot see the table. The
// setting keeps count() from returning no row at all.
const boundTo = (table: string, uuid: string) => ({
  condition: `(SELECT throwIf(count() != 1, ${literal(`${table} is not the table that this copy began with`)}) FROM system.tables WHERE database = currentDatabase() AND name = ${literal(table)} AND toString(uuid) = ${literal(uuid)}) = 0`,
  settings: "empty_result_for_aggregation_by_empty_set = 0",
});

// The partition of every row by what is stored, in the time zone of the server.
const storedSettings =
  "optimize_use_projections = 0, optimize_use_implicit_projections = 0, session_timezone = ''";

// Every value of a row, so that NULL and an empty value, or a value that moved to
// the next column, count as different. The sum has room for 2^128 rows.
const checksum = (table: string, values: readonly string[], where: string) =>
  `(SELECT tuple(count(), sum(toUInt256(reinterpretAsUInt128(sipHash128(tuple(${values.join(", ")})))))) FROM ${table} WHERE ${where})`;

const describeCopy = Effect.fn("Rebuild.describe")(function* (
  r: Rebuild,
  source: Table,
  target: Table,
) {
  const reason = misfit(r, source, target);
  if (reason) return yield* fault(r.copy.path, reason);
  const content = yield* contentOf(source.name);
  const ranges = yield* split(source, target.partitionKey, content);
  const names = target.columns.map((c) => quote(c.name));
  const values = target.columns.map((c) => {
    const from = source.columns.find((s) => s.name === c.name)!;
    return from.type === c.type
      ? quote(c.name)
      : `CAST(${quote(c.name)}, ${literal(c.type)})`;
  });
  const same = (range: { source: string; target: string }) =>
    `SELECT ${checksum(r.table, values, range.source)} = ${checksum(r.fresh, names, range.target)} AS ok SETTINGS ${allRows}`;
  const insert = (where: string, settings: string) =>
    `INSERT INTO ${r.fresh} (${names.join(", ")}) SELECT ${values.join(", ")} FROM ${r.table} WHERE ${where} SETTINGS ${settings}`;
  const { condition, settings } = boundTo(r.fresh, target.uuid);
  const batches = ranges.map((range) => ({
    sql: insert(
      `(${range.source}) AND ${condition}`,
      `${copySettings}, ${settings}`,
    ),
    verify: same(range),
  }));
  return {
    job: rebuildJob(r.migration, target.uuid),
    // A write to the source changes only the last part. The first one has the
    // statements of version 0.9.0, so that a copy that it started can continue.
    // Later additions do not change which rows a batch copies.
    digest: [
      hash([
        "rebuild",
        names,
        values,
        ranges.map((range) => insert(range.source, digestSettings)),
      ]),
      hash([source.uuid, target.uuid]),
      content.digest,
    ].join(":"),
    batches,
    verify: same({ source: "1", target: "1" }),
    content,
  };
});

// The restarts of this rebuild that can still send something, or whose
// statements can still arrive.
const openRestarts = (r: Rebuild, history: readonly Event[]) =>
  [
    ...Map.groupBy(
      history.filter(
        (e) => rebuildOf(e.path) === r.migration && e.path.endsWith("/restart"),
      ),
      (e) => e.attempt,
    ).values(),
  ].flatMap((group) =>
    group.every((e) => e.phase === "started") ? [group[0]!] : [],
  );
const lostRestart = (r: Rebuild) =>
  `A clickbox rebuild restart is still running, or nobody recorded its end. Its statements can still rename, drop or create ${r.fresh}. If none is running, run clickbox rebuild resolve ${r.table}.`;
const again = (r: Rebuild) =>
  `Run clickbox rebuild restart ${r.table} to begin again with an empty ${r.fresh}. ${r.table} keeps all its rows.`;
// Without a query log nobody can settle an insert, but a new copy is safe.
const orRestart = (r: Rebuild, records: readonly Event[]) =>
  openWrites(records).every(isBound)
    ? ` If the query log has no record of it, run clickbox rebuild restart ${r.table} instead.`
    : "";
export const keepPaused = (r: Rebuild) =>
  `Keep writes to ${r.table} paused until clickbox migrate apply has swapped the tables.`;

const summarize = (
  state: string,
  completed = 0,
  total = 0,
  reason?: string,
) => ({ state, completed, total, reason });
type State = ReturnType<typeof summarize> & {
  source?: Table;
  target?: Table;
  // The rest needs both tables, and the last two a copy that can continue.
  job?: string;
  records: Event[];
  copy?: Effect.Success<ReturnType<typeof describeCopy>>;
  batches?: Detail[];
};
// Where the copy of a rebuild stands, from the journal and the live tables.
const copyState = Effect.fn("Rebuild.state")(function* (
  r: Rebuild,
  history: readonly Event[],
  // Until the migration has created it, the name can belong to the new table of
  // an earlier rebuild that still waits for its rename.
  created = true,
) {
  const source = yield* inspect(r.table);
  const target = created ? yield* inspect(r.fresh) : undefined;
  const job = target && rebuildJob(r.migration, target.uuid);
  const records = job ? eventsFor(history, job) : [];
  const is = (
    ...[state, completed, total, reason]: Parameters<typeof summarize>
  ): State => ({
    ...summarize(state, completed, total, reason),
    records,
    ...(source && { source }),
    ...(target && { target }),
    ...(job && { job }),
  });
  if (openRestarts(r, history).length)
    return is("blocked", 0, 0, lostRestart(r));
  // Migrations create both in a new database, and nothing has rows yet.
  if (!source) return is("empty");
  if (!target) return is(source.empty ? "empty" : "not created");
  const sent = withoutRejections(records);
  const passed = new Set(
    sent.flatMap((e) =>
      e.phase === "verified" && e.path.startsWith("v2/check/") ? [e.path] : [],
    ),
  ).size;
  if (sent.some((e) => e.path === "closed"))
    return is("closed", passed, 0, "The copy was given up. " + again(r));
  if (!sent.length && !target.empty)
    return is(
      "blocked",
      0,
      0,
      `${r.fresh} has rows that no recorded copy wrote. ${again(r)}`,
    );
  if (!sent.length && source.empty) return is("empty");
  const copy = yield* describeCopy(r, source, target);
  const before = sent[0]?.digest.split(":");
  const now = copy.digest.split(":");
  const total = copy.batches.length;
  if (before && before[2] !== now[2])
    return is(
      "blocked",
      passed,
      total,
      `${r.table} was written to after the copy started, so ${r.fresh} may lack rows. Pause writes. ${again(r)}`,
    );
  if (before && before[0] !== now[0])
    return is(
      "blocked",
      passed,
      total,
      `The columns of the tables, or how this version of Clickbox splits the copy, changed after it started. ${again(r)}`,
    );
  const progress = reduceBatches(
    records,
    copy.digest,
    copy.batches.map(() => ({ from: "", to: "" })),
  );
  return {
    ...is(
      progress.state,
      progress.completed,
      total,
      progress.resolvable
        ? `The outcome of an insert is unknown. Make sure that no run is active, then run clickbox rebuild resolve ${r.table}.${orRestart(r, records)}`
        : progress.state === "blocked"
          ? `The history of the copy is not consistent. ${again(r)}`
          : undefined,
    ),
    copy,
    batches: progress.batches,
  };
});

const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
const size = (bytes: bigint) => {
  let value = Number(bytes);
  let unit = 0;
  for (; value >= 1024 && unit < units.length - 1; unit++) value /= 1024;
  return value.toFixed(unit ? 1 : 0) + " " + units[unit];
};
const number = (n: bigint) => n.toLocaleString("en-US");
export const describeSize = ({
  rows,
  bytes,
}: {
  rows?: bigint;
  bytes: bigint;
}) =>
  rows === undefined
    ? size(bytes)
    : `${number(rows)} rows (${size(bytes)} on disk)`;

const freeSpace = Effect.fn("Rebuild.freeSpace")(function* (policy: string) {
  const [disks] = yield* read(
    { n: Schema.String, free: Schema.String },
    "SELECT toString(count()) AS n, toString(sum(unreserved_space)) AS free FROM system.disks WHERE name IN (SELECT arrayJoin(disks) FROM system.storage_policies WHERE policy_name={policy:String})",
    { policy },
  );
  return disks!.n === "0" ? undefined : BigInt(disks!.free);
});

// A row policy hides rows from the copy and from its check alike, and it can come
// at any time. The server counts all rows of a table without it, but also those
// that are only marked as deleted, so count these too. Call this on both sides of
// a comparison.
const checkAllRows = Effect.fn("Rebuild.checkAllRows")(function* (
  r: Rebuild,
  path: string,
) {
  const db = yield* Database;
  const all = (table: string) =>
    `(SELECT count() FROM ${table}) = (SELECT total_rows FROM system.tables WHERE database=currentDatabase() AND name='${table}')`;
  // A merge between the two numbers can remove deleted rows.
  for (let tries = 1; ; tries++) {
    const rows = yield* db.rows(
      `SELECT ${all(r.table)} AND ${all(r.fresh)} AS ok SETTINGS apply_deleted_mask = 0, ${allRows}`,
    );
    if (verified(rows)) return;
    if (tries === 10)
      return yield* fault(
        path,
        `This user cannot read all rows of ${r.table} or ${r.fresh}, or something is writing to them. Drop the row policies on both tables and make sure that writes are paused. If the copy started under a policy, its check fails after that, and clickbox rebuild restart ${r.table} begins again.`,
      );
    yield* Effect.sleep("100 millis");
  }
});

/** Why nothing can compare the values of a column, or undefined. */
export const uncheckedType = (
  columns: readonly { readonly name: string; readonly type: string }[],
) => {
  const column = columns.find((c) =>
    /\b(JSON|Object|Dynamic|AggregateFunction)\b/.test(
      c.type.replace(/'(?:[^'\\]|\\.)*'/g, ""),
    ),
  );
  return column
    ? `Column ${column.name} has type ${column.type}, which a rebuild cannot verify yet.`
    : undefined;
};

// A new table keeps the time zone of the session that creates it until the server
// restarts. After that, ClickHouse would look for its rows in other partitions, or
// under other values of the sorting key. An expression such as toDateTime(n) needs
// no column with a time for this.
export const checkZone = Effect.fn("Rebuild.checkZone")(function* (r: Rebuild) {
  const [zone] = yield* read(
    { session: Schema.String, server: Schema.String },
    "SELECT timezone() AS session, serverTimezone() AS server",
  );
  if (zone!.session !== zone!.server)
    return yield* fault(
      r.table,
      `This account uses the time zone ${zone!.session}, and the server uses ${zone!.server}. The new table could store rows in the wrong partitions. Set session_timezone = '' for this account. Nothing was changed.`,
    );
});

// Nobody can know in advance how much of these the copy needs, for example
// because the bytes of the new table depend on how ClickHouse will store it.
const unknownNeed = [
  "max_bytes_to_read",
  "max_bytes_to_read_leaf",
  "max_columns_to_read",
  "max_temporary_columns",
  "max_temporary_non_const_columns",
];
/** Before a copy starts: refuses limits that could stop it at its end. */
export const checkLimits = Effect.fn("Rebuild.checkLimits")(function* (
  r: Rebuild,
) {
  const [limits] = yield* read(
    { found: Schema.Array(Schema.String) },
    `SELECT [${unknownNeed.map((name) => `toString(getSetting('${name}'))`).join(", ")}] AS found SETTINGS ${allRows}`,
  ).pipe(
    Effect.mapError(() =>
      fault(
        r.copy.path,
        "Cannot check the limits of this account. Nothing was copied.",
      ),
    ),
  );
  const at = limits!.found.findIndex((value) => value !== "0");
  if (at < 0) return;
  const name = unknownNeed[at]!;
  return yield* fault(
    r.copy.path,
    `This account has the limit ${name} = ${limits!.found[at]}. Clickbox cannot know in advance how many ${name.includes("bytes") ? "bytes the last check of the copy reads" : "columns the copy needs"}, so the limit could stop the rebuild while writes are paused. Remove the limit for this account during the rebuild, or use another account. Nothing was copied.`,
  );
});

// Reads the rows as the copy and its last check do, and computes what the new
// table computes for them, to find problems before writes are paused. It writes
// nothing. It is a help and can miss things.
export const rehearseCopy = Effect.fn("Rebuild.rehearseCopy")(function* (
  r: Rebuild,
  source: Table,
  content: Content,
  pending: MigrationSteps,
) {
  // Then the columns can be other ones than the definition names.
  const before = pending.findIndex((s) => s.path === r.create.path);
  if (
    singleSteps(pending.slice(0, Math.max(before, 0))).some(
      (s) => s.target === r.table || ("to" in s && s.to === r.table),
    )
  )
    return {
      later: `Earlier migrations still change ${r.table}, so its rows are not checked yet. Once they are applied, run clickbox migrate apply again before you pause writes. It then checks them.`,
    };
  const definition = yield* computedOnInsert(r.create.sql);
  const values = source.columns.map((c) => {
    const type = definition.types.get(c.name);
    // Only an integer type can differ.
    return /^U?Int\d+$/.test(c.type) &&
      type &&
      type !== c.type &&
      /int/i.test(type)
      ? `CAST(${quote(c.name)}, ${literal(type)})`
      : quote(c.name);
  });
  // The size of the statements of the copy, without reading rows. The largest one
  // compares a batch. The third hash is for the longer names and settings that
  // the others have.
  const lengthOf = (range: { source: string; target: string }) =>
    range.source.length + range.target.length;
  const ranges = yield* split(source, definition.partition ?? "", content);
  // Somebody can have deleted all rows since.
  const longest = ranges.sort((a, b) => lengthOf(b) - lengthOf(a))[0] ?? {
    source: "1",
    target: "1",
  };
  const parts = [
    checksum(r.table, values, `0 AND (${longest.source})`),
    checksum(
      r.table,
      source.columns.map((c) => quote(c.name)),
      `0 AND (${longest.target})`,
    ),
    checksum(r.table, values, "0"),
  ];
  const db = yield* Database;
  yield* db
    .rows(`EXPLAIN SELECT tuple(${parts.join(", ")}) SETTINGS ${allRows}`)
    .pipe(
      Effect.mapError((error) =>
        serverException(error)
          ? fault(
              r.copy.path,
              `ClickHouse refuses statements as large as those of the copy with ${error.reason}. Raise the limits for this account, such as max_query_size and max_ast_elements.`,
            )
          : error,
      ),
    );
  yield* Console.error(
    `Clickbox: Looking for rows that do not fit the new table, in ${number(content.rows)} rows (${size(content.bytes)}) of ${r.table}. This finds most problems, not all of them. Nothing is written, and writes do not need to be paused yet.`,
  );
  const { refused, skipped } = yield* rehearse(
    r.table,
    definition,
    `(SELECT ${source.columns.map((c, i) => `${values[i]} AS ${quote(c.name)}`).join(", ")} FROM ${r.table})`,
    checksum(r.table, values, "1"),
    allRows,
  );
  if (refused) return yield* fault(r.copy.path, refused);
  return skipped.length
    ? {
        note: `Clickbox cannot check ${skipped.join(", ")} before the copy. If a row does not fit, the copy stops and ${r.table} keeps all its rows.`,
      }
    : {};
});

// Everything about the source that would make the copy wrong, or that would stop
// it only after a long time.
export const checkSource = Effect.fn("Rebuild.checkSource")(function* (
  r: Rebuild,
  source: Table,
  target: Table | undefined,
) {
  const db = yield* Database;
  const refuse = (reason: string) =>
    Effect.fail(fault(r.copy.path, reason + " Nothing was copied."));
  const unreadable = (what: string) => () =>
    fault(r.copy.path, `Cannot check ${what}. Nothing was copied.`);
  const granted = (grant: string, table: string) =>
    db.granted?.(`${grant} ON ${table}`) ?? Effect.succeed(false);
  // Without this grant, ClickHouse shows no policies and reports no error.
  if (!(yield* granted("SHOW ROW POLICIES", r.table)))
    return yield* refuse(
      `Cannot see whether ${r.table} has a row policy, which would hide rows from the copy. Grant SHOW ROW POLICIES on both tables.`,
    );
  const policies = yield* read(
    { name: Schema.String },
    "SELECT name FROM system.row_policies WHERE database IN (currentDatabase(),'') AND table IN ({a:String},{b:String},'')",
    { a: r.table, b: r.fresh },
  ).pipe(Effect.mapError(unreadable("the row policies")));
  if (policies.length)
    return yield* refuse(
      `Row policy ${policies[0]!.name} applies to ${r.table} or ${r.fresh}. A policy hides rows from the copy and follows the name of a table, so a rebuild does not support it.`,
    );
  // The names swap, and grants follow the names.
  for (const [table, grant] of [
    [r.table, "SELECT, INSERT, CREATE TABLE, DROP TABLE"],
    [r.fresh, "SELECT, INSERT, CREATE TABLE, DROP TABLE"],
    [r.old, "INSERT, CREATE TABLE"],
  ] as const)
    if (!(yield* granted(grant, table)))
      return yield* refuse(
        `The copy and the swap need more grants. Grant ${grant} on ${table}.`,
      );
  // A server can forbid an account to change a setting.
  const needed = `${copySettings}, apply_deleted_mask = 0, ${storedSettings}`;
  const allowed = yield* db.rows(`SELECT 1 SETTINGS ${needed}`).pipe(
    Effect.as(true),
    Effect.catch((error) =>
      serverException(error) ? Effect.succeed(false) : Effect.fail(error),
    ),
  );
  if (!allowed)
    return yield* refuse(
      `The server does not let this account use the settings of the copy. Allow it to set ${needed}.`,
    );
  yield* checkZone(r);
  // The copy reads these only when writes are paused.
  yield* db
    .rows("SELECT 1 FROM system.processes, system.asynchronous_inserts LIMIT 0")
    .pipe(Effect.mapError(unreadable("the running and queued inserts")));
  const parts = yield* partitionParts(source.partitionKey);
  if (parts.length && !source.shadowed) yield* movesRows(source, parts);
  // `rebuild run` creates this table and writes to it.
  const jobs = backfillTable(yield* JournalName);
  if (
    !(yield* (
      db.granted?.(`SELECT, INSERT, CREATE TABLE ON ${jobs}`) ??
      Effect.succeed(false)
    ))
  )
    return yield* refuse(
      `Clickbox records the copy in ${jobs}. Grant SELECT, INSERT, CREATE TABLE on it.`,
    );
  const unsupported = uncheckedType(source.columns);
  if (unsupported) return yield* refuse(unsupported);
  // A part from before the column existed has no value, so every read computes
  // one. The copy keeps the first and could never be verified.
  const unstable = [];
  const defaults = source.columns.filter((c) => c.value);
  if (defaults.length) {
    // The name of this column depends on the version of the server.
    const [flag] = yield* read(
      { name: Schema.String },
      "SELECT name FROM system.columns WHERE database='system' AND table='functions' AND name IN ('deterministic','is_deterministic')",
    );
    const functions = new Set(
      (yield* read(
        { name: Schema.String },
        `SELECT lower(name) AS name FROM system.functions WHERE ${flag ? `ifNull(${flag.name}, 0) = 0` : "1"}`,
      )).map((f) => f.name),
    );
    for (const c of defaults as Column[])
      if (
        (c.value.match(/\w+(?=\s*\()/g) ?? []).some((name) =>
          functions.has(name.toLowerCase()),
        )
      )
        unstable.push(c.name);
  }
  for (const column of unstable)
    if (
      (yield* db.rows(
        "SELECT 1 FROM system.parts WHERE active AND database=currentDatabase() AND table={table:String} AND rows > 0 AND name NOT IN (SELECT name FROM system.parts_columns WHERE active AND database=currentDatabase() AND table={table:String} AND column={column:String}) LIMIT 1",
        { table: r.table, column },
      )).length
    )
      return yield* refuse(
        `Older rows of ${r.table} have no stored ${column}, and its default can give another value on every read. Run ALTER TABLE ${r.table} MATERIALIZE COLUMN ${quote(column)} first.`,
      );
  const content = yield* contentOf(source.name);
  const free = yield* freeSpace((target ?? source).policy).pipe(
    Effect.mapError(unreadable("the free disk space")),
  );
  if (free === undefined)
    return yield* fault(
      r.copy.path,
      "Cannot check the free disk space. Grant SELECT on system.disks and system.storage_policies.",
    );
  const copied = target ? (yield* contentOf(r.fresh)).bytes : 0n;
  const space = (content.bytes * 12n) / 10n - copied;
  if (space > free)
    return yield* refuse(
      `The copy can need ${size(space)}, and ${size(free)} are free.`,
    );
  return { content, free };
});

type Content = Effect.Success<ReturnType<typeof contentOf>>;
/** Changes to stored rows that must end before a copy, or undefined. */
export const unsettledRows = (r: Rebuild, content: Content) =>
  content.mutating
    ? `A mutation of ${r.table} is still running. Wait until system.mutations shows it as done, then try again.`
    : content.patched
      ? `Lightweight updates of ${r.table} are not merged yet. Run ALTER TABLE ${r.table} APPLY PATCHES, then try again.`
      : undefined;

/** Other jobs that have started. No copy starts before they are finished. */
export const otherJobs = Effect.fn("Rebuild.otherJobs")(function* (
  root: string,
  r: Rebuild,
  history: readonly Event[],
) {
  const names = unfinished(history).filter((n) => rebuildOf(n) !== r.migration);
  const [present] = yield* withFiles(root, names);
  if (present) return { refuse: true, reason: finishFirst(present) };
  return names.length
    ? {
        refuse: false,
        reason: `These jobs have started and are not verified, and their files are not in this checkout: ${names.join(", ")}. Finish them from the checkout that has their files before you pause writes. If they are given up, clickbox rebuild run asks you to confirm that.`,
      }
    : undefined;
});
const finishFirst = (job: string) =>
  `${jobLabel(job)} has started and is not verified, and the swap would wait for it. Finish it before this copy starts. Check clickbox ${rebuildOf(job) ? "rebuild status <table>" : "backfill status " + job}.`;

// What would make a copy wrong if it started right now.
const checkQuiet = Effect.fn("Rebuild.checkQuiet")(function* (
  r: Rebuild,
  content: Content,
) {
  const db = yield* Database;
  const unsettled = unsettledRows(r, content);
  if (unsettled) return yield* fault(r.table, unsettled);
  // These end after the copy has read the table. Views can also write to it,
  // which only the check for late writes sees.
  // An insert from another database names this one.
  const word = `(^|\\W)${r.table}(\\W|$)`;
  const writing = yield* db.rows(
    "SELECT 1 FROM system.processes WHERE query_kind='Insert' AND match(query,{word:String}) AND (current_database=currentDatabase() OR match(query,concat('(^|\\\\W)',regexpQuoteMeta(currentDatabase()),'(\\\\W|$)'))) LIMIT 1",
    { word },
  );
  const queued = writing.length
    ? []
    : yield* db.rows(
        "SELECT 1 FROM system.asynchronous_inserts WHERE database=currentDatabase() AND table={table:String} LIMIT 1",
        { table: r.table },
      );
  if (writing.length || queued.length)
    return yield* fault(
      r.table,
      "An insert that names this table is still running or queued. Pause writes, wait for it, then try again.",
    );
});

/**
 * The first rebuild that has rows to copy. `migrate apply` runs only what comes
 * before `index`, because it never copies stored rows itself.
 */
export const waitingRebuild = Effect.fn("Rebuild.waiting")(function* (
  root: string,
  id: string | undefined,
  steps: MigrationSteps,
  pending: MigrationSteps,
  events: readonly Event[],
  // People and CI run plan often, so only apply reads the whole table.
  applies: boolean,
) {
  const rebuilds = rebuildsIn(steps).filter((r) => pending.includes(r.swap));
  if (!rebuilds.length) return undefined;
  if (!id)
    return yield* fault(rebuilds[0]!.copy.path, "A project UUID is required.");
  const history = yield* jobJournal(id).read;
  for (const r of rebuilds) {
    // Without its UUID, no command could settle or restart the copy.
    if (pending.includes(r.create)) {
      yield* recordsTables(r.create.path);
      // Also for an empty table, because it gets rows later.
      yield* checkZone(r);
    } else {
      const tracked = (yield* recordedIdentities(
        steps.slice(0, steps.length - pending.length),
        events,
      )).get(r.fresh);
      const closed = `${rebuildJob(r.migration, tracked ?? "")}/closed`;
      if (
        history.some((e) => e.path === closed) &&
        (yield* tableUuid(r.fresh)) !== tracked
      )
        return yield* fault(
          r.fresh,
          `clickbox rebuild restart ${r.table} did not finish. Run it again.`,
        );
    }
    const state = yield* copyState(r, history, !pending.includes(r.create));
    if (state.state === "empty" || state.state === "verified") continue;
    const path = pending.includes(r.copy) ? r.copy.path : r.swap.path;
    const at = { index: pending.findIndex((s) => s.path === path), path };
    if (state.reason) return { ...at, table: r.table, reason: state.reason };
    const { content, free } = yield* checkSource(
      r,
      state.source!,
      state.target,
    );
    const views = state.source!.views;
    const started = withoutRejections(state.records).length > 0;
    if (!started) yield* checkLimits(r);
    const unchecked: { note?: string; later?: string } =
      applies && !started
        ? yield* rehearseCopy(r, state.source!, content, pending)
        : {};
    // Nobody should pause writes only to learn this.
    // Once the copy has sent something, they are paused already.
    const first = started
      ? []
      : [
          unsettledRows(r, content),
          (yield* otherJobs(root, r, history))?.reason,
          unchecked.later,
        ].filter(Boolean);
    return {
      ...at,
      table: r.table,
      reason: [
        `${r.table} holds ${number(content.rows)} rows (${size(content.bytes)}, ${size(free)} free).`,
        state.completed
          ? `${state.completed} of ${state.total} batches are copied.`
          : "",
        views.length ? `These views read it: ${views.join(", ")}.` : "",
        applies || started
          ? (unchecked.note ?? "")
          : "clickbox migrate apply first looks for rows that do not fit the new table.",
        ...(first.length ? ["Do not pause writes yet.", ...first] : []),
        `${first.length ? "After that, pause" : "Pause"} writes, then run clickbox rebuild run ${r.table} --ingestion-paused.`,
        keepPaused(r),
      ]
        .filter(Boolean)
        .join(" "),
    };
  }
  return undefined;
});

/**
 * Right before the swap: nothing to copy, or a verified copy of what the source
 * still holds. Call this after the start of the swap is recorded.
 */
export const checkCopied = Effect.fn("Rebuild.checkCopied")(function* (
  id: string | undefined,
  steps: MigrationSteps,
  step: MigrationSteps[number],
) {
  const r = rebuildsIn(steps).find((r) => r.swap.path === step.path);
  if (!r || !id) return;
  const state = yield* copyState(r, yield* jobJournal(id).read);
  if (state.state === "empty" && state.source && state.target) return;
  if (state.state !== "verified")
    return yield* fault(
      step.path,
      state.reason ??
        `${r.table} has rows that are not copied yet. Pause writes, then run clickbox rebuild run ${r.table} --ingestion-paused.`,
    );
  const { digest } = yield* contentOf(r.fresh);
  if (
    !state.records.some(
      (e) => e.path === "verified" && e.attempt.split(":")[1] === digest,
    )
  )
    return yield* fault(
      step.path,
      `${r.fresh} was written to after the copy was verified. ${again(r)}`,
    );
  yield* checkAllRows(r, step.path);
  // Also finds a part that somebody dropped from either table.
  const same = verified(
    yield* (yield* Database).rows(
      `SELECT (SELECT count() FROM ${r.table}) = (SELECT count() FROM ${r.fresh}) AS ok SETTINGS ${allRows}`,
    ),
  );
  yield* checkAllRows(r, step.path);
  if (!same)
    return yield* fault(
      step.path,
      `${r.fresh} has another number of rows than ${r.table}, although the copy was verified. Something else writes to it. ${again(r)}`,
    );
});

// Whether the old table changed after it was compared with the new one.
const hasLateRows = Effect.fn("Rebuild.hasLateRows")(function* (
  id: string,
  migration: string,
  table: string,
  old: string,
) {
  const job = rebuildJob(migration, yield* tableIdentity(table));
  const [done] = eventsFor(yield* jobJournal(id).read, job).filter(
    (e) => e.path === "verified",
  );
  // A table that this account cannot see looks empty.
  if (!(yield* inspect(old)))
    return yield* fault(old, "Cannot see this table.");
  const { digest, rows } = yield* contentOf(old);
  return done ? done.digest.split(":")[2] !== digest : rows > 0n;
});

/** After the last statement of a rebuild: whether a write came too late. */
export const checkLateWrites = Effect.fn("Rebuild.checkLateWrites")(function* (
  id: string | undefined,
  steps: MigrationSteps,
  step: MigrationSteps[number],
) {
  const r = rebuildsIn(steps).find((r) => r.rename.path === step.path);
  if (!r || !id) return;
  if (!(yield* hasLateRows(id, r.migration, r.table, r.old))) return;
  return yield* fault(
    r.swap.path,
    `The swap is done, but ${r.table} was written to right before it. Those rows are only in ${r.old} and not in ${r.table}. Compare both tables and add what is missing before you resume writes or drop ${r.old}.`,
  );
});

/** `migrate resolve` can end a rebuild too, and then `migrate apply` does not look. */
export const checkResolved = Effect.fn("Rebuild.checkResolved")(function* (
  root: string,
  path: string,
) {
  const steps = yield* load(root);
  const step = steps.find((s) => s.path === path);
  if (rebuildsIn(steps).some((r) => r.rename === step))
    yield* checkLateWrites(yield* projectId(root), steps, step!).pipe(
      Effect.provideService(Database, yield* safely(path)),
    );
});

// The apply that ended a rebuild can have stopped before it looked for late rows.
// This says only what is known about the old table. Whether writes are safe can
// also depend on later migrations.
const lookAgain = Effect.fn("Rebuild.lookAgain")(function* (
  id: string,
  r: Rebuild,
  now: { table?: string; old?: string },
) {
  const late =
    now.table && now.old
      ? yield* Effect.option(hasLateRows(id, r.migration, now.table, now.old))
      : Option.none();
  return {
    unchanged: late._tag === "Some" && !late.value,
    text:
      late._tag === "None"
        ? `Clickbox cannot check ${now.old ?? "the old table"} for rows that came after the copy. If migrate apply or migrate resolve ended with an error, compare both tables before you resume writes.`
        : late.value
          ? `${now.old} has changed since the copy, so rows can be missing from ${now.table}. Unless you have added them already, keep writes paused and compare both tables.`
          : "Clickbox sees no changes to it since the copy.",
  };
});

const pick = Effect.fn("Rebuild.pick")(function* (
  root: string,
  id: string,
  table: string,
  history: readonly Event[],
) {
  const steps = yield* load(root);
  const migrations = yield* MigrationJournal.pipe(
    Effect.provide(MigrationJournal.clickhouse(id)),
  );
  const events = yield* migrations.read;
  // Before the plan, which fails if a later statement has an unknown outcome.
  // The error of that apply does not say this.
  const last = rebuildsIn(steps).findLast((r) => r.table === table);
  // A migration that is missing or different in this checkout can be a newer
  // rebuild, which needs writes to stay paused. Then the plan fails.
  const directories = new Set(steps.map((s) => s.path.split("/")[0]));
  const ended = new Set(
    events.flatMap((e) =>
      ["succeeded", "verified", "accepted"].includes(e.phase) ? [e.path] : [],
    ),
  );
  if (
    last &&
    withoutRejections(events).every((e) =>
      steps.some(
        (s) =>
          s.digest === e.digest &&
          // One record can cover a whole migration.
          (s.path === e.path || s.path.startsWith(e.path + "/")),
      ),
    ) &&
    ended.has(last.rename.path)
  ) {
    // A later migration can have moved or dropped a table again.
    const later = steps.slice(steps.indexOf(last.rename) + 1);
    const known = (paths: ReadonlySet<string>) =>
      afterRebuild(
        last,
        later.filter(
          (s) => paths.has(s.path) || paths.has(migrationOf(s.path)),
        ),
      );
    const now = known(ended);
    const sent = new Set(withoutRejections(events).map((e) => e.path));
    const maybe = known(sent);
    if (now.table !== maybe.table || now.old !== maybe.old)
      return yield* fault(
        table,
        "This rebuild is done, but a later statement that moves or drops one of its tables has an unknown outcome. Check clickbox migrate status and settle it with clickbox migrate resolve before you write to the table or drop one.",
      );
    if (!now.table)
      return yield* fault(
        table,
        "This rebuild is done. A later migration dropped the table.",
      );
    return yield* fault(
      table,
      [
        "This rebuild is done.",
        now.table === table
          ? ""
          : `A later migration renamed the table to ${now.table}.`,
        now.old ? `The rebuild kept the old rows in ${now.old}.` : "",
        (yield* lookAgain(id, last, now)).text,
      ]
        .filter(Boolean)
        .join(" "),
    );
  }
  const pending = yield* Effect.fromResult(plan(steps, events)).pipe(
    Effect.catch((error) => {
      // The copy belongs to a migration by its name.
      const lost = unfinished(history).map(rebuildOf);
      const migration = lost.find((m) => m && !directories.has(m));
      return Effect.fail(
        error instanceof DivergentHistory && migration
          ? fault(
              migration,
              "The copy of this rebuild has started, but the migration is not in this checkout. Restore it under this name. No other copy was started.",
            )
          : error,
      );
    }),
  );
  const applied = steps.slice(0, steps.length - pending.length);
  const r = rebuildsIn(steps).find(
    (r) => r.table === table && pending.includes(r.swap),
  );
  if (!r)
    return yield* fault(
      table,
      last
        ? "The tables are swapped, but the old one still has the new name. Keep writes paused and run clickbox migrate apply."
        : "No migration rebuilds this table. Check migrate status.",
    );
  if (!applied.includes(r.create)) {
    // An earlier rebuild of this table can still miss rows, and this one would
    // copy the table without them.
    const earlier = rebuildsIn(applied)
      .filter((x) => applied.includes(x.rename))
      .map((x) => ({
        x,
        now: afterRebuild(x, applied.slice(applied.indexOf(x.rename) + 1)),
      }))
      .findLast(({ now }) => now.table === table);
    if (earlier?.now.old) {
      const { unchanged, text } = yield* lookAgain(id, earlier.x, earlier.now);
      if (!unchanged) return yield* fault(earlier.x.rename.path, text);
    }
    return yield* fault(
      r.create.path,
      `Run clickbox migrate apply first. It creates ${r.fresh}.`,
    );
  }
  return { r, steps, migrations, events, pending, applied };
});

// The same rule as for the swap, before anybody pauses writes for the copy.
const checkOthers = Effect.fn("Rebuild.checkOthers")(function* (
  root: string,
  job: string,
  history: readonly Event[],
  confirm: string | undefined,
) {
  const names = unfinished(history).filter((name) => name !== job);
  const [present] = yield* withFiles(root, names);
  if (present) return yield* fault(job, finishFirst(present));
  const token = names.length ? hash([job, names]).slice(0, 20) : undefined;
  if (confirm === token) return;
  return yield* fault(
    job,
    token
      ? `These jobs have started and are not verified, and their files are not in this checkout: ${names.join(", ")}. Finish them from the checkout that has their files. If they are given up and run nowhere, pass --confirm ${token}. The plan of the swap asks again.`
      : "No approval required. Remove --confirm.",
  );
});

export type RebuildOptions = {
  paused?: boolean;
  batches?: number;
  batch?: number;
  confirm?: string;
  report?: (line: string) => void;
};
const rebuildAction = Effect.fn("Rebuild.action")(function* (
  root: string,
  table: string,
  action: string,
  options: RebuildOptions,
) {
  const id = yield* projectId(root);
  if (!id) return yield* fault(table, "A project UUID is required.");
  if (["run", "resume", "restart"].includes(action))
    yield* checkReplicas({ project: true, jobs: true });
  const journal = jobJournal(id);
  const history = yield* journal.read;
  const picked = yield* pick(root, id, table, history);
  const { r } = picked;
  if (action === "restart")
    return yield* restart(root, id, picked, history, options.confirm);
  if (action === "resolve")
    return yield* resolve(id, picked, history, options.batch, options.confirm);
  const state = yield* copyState(r, history);
  const job = state.job;
  // Read the journal only now, so that no restart can come between the checks of
  // the copy and this. Do it before anything says that the copy is verified.
  const notGivenUp = Effect.gen(function* () {
    if ((yield* journal.read).some((e) => e.path === job + "/closed"))
      return yield* fault(
        r.fresh,
        `clickbox rebuild restart ${table} has given up this copy, so it does not count. Run clickbox rebuild status ${table}.`,
      );
  });
  if (state.state === "verified") yield* notGivenUp;
  const result = (
    now: Partial<ReturnType<typeof summarize>> = {},
    next?: string,
  ) => ({
    table,
    state: now.state ?? state.state,
    completed: now.completed ?? state.completed,
    total: state.total,
    reason: now.reason ?? state.reason,
    next,
  });
  const paused = history.filter((e) => e.path === job + ".pause");
  const pauses = paused.length;
  // A resume has the ID of the pause that it ends, so two of them at the same
  // time do not end a later pause as well.
  const resumed = new Set(
    history.flatMap((e) => (e.path === job + ".resume" ? [e.attempt] : [])),
  );
  const waiting = paused.filter((e) => !resumed.has(e.attempt));
  const requested = waiting.length > 0 && state.state !== "verified";
  const swap = `Run clickbox migrate plan and migrate apply to swap the tables. ${keepPaused(r)}`;
  if (action === "status") {
    const open = openWrites(state.records);
    if (
      open.length &&
      (yield* Effect.forEach(open, (e) => running(e.attempt))).every(Boolean)
    )
      return {
        ...result({ state: "running" }, keepPaused(r)),
        reason: undefined,
      };
    return result(
      requested && !state.reason ? { state: "pause requested" } : {},
      state.state === "verified" ? swap : undefined,
    );
  }
  if (!job || state.state === "not created")
    return yield* fault(
      r.fresh,
      `This table is missing, although ${r.create.path} created it. ${again(r)}`,
    );
  const digest = state.copy?.digest ?? state.records[0]?.digest ?? "";
  const append = (
    path: string,
    phase: Event["phase"],
    attempt: string = crypto.randomUUID(),
    started?: number,
  ) =>
    journal.append({
      path,
      phase,
      digest,
      attempt,
      ...(started === undefined
        ? {}
        : { duration_ms: String(Math.round(performance.now() - started)) }),
    });
  if (action === "pause") {
    if (state.state === "verified") return result({}, swap);
    if (!requested) {
      yield* journal.prepare;
      yield* append(job + ".pause", "pause");
    }
    return result({ state: "pause requested" }, keepPaused(r));
  }
  if (state.state === "verified") return result({}, swap);
  if (state.state === "empty")
    return yield* fault(
      table,
      "There are no rows to copy. Run clickbox migrate apply.",
    );
  const { copy, batches, reason, source } = state;
  if (reason || !copy || !batches || !source)
    return yield* fault(table, reason!);
  if (requested && action === "run")
    return yield* fault(
      table,
      `Pause requested. Use clickbox rebuild resume ${table} --ingestion-paused to continue.`,
    );
  const limit = options.batches;
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))
    return yield* fault(table, "Expected positive --batches.");
  // Only a copy that has sent nothing waits for the others. One that has started
  // must be able to finish, or they would wait for each other. No backfill waits
  // for a copy that has only refused attempts.
  if (!withoutRejections(state.records).length)
    yield* checkOthers(root, job, history, options.confirm);
  const { steps, pending, events } = picked;
  // Whatever would refuse the swap should do so before the copy.
  yield* preflight(
    root,
    steps,
    pending,
    yield* validateDeployment(steps),
    id,
    events,
  );
  yield* checkSource(r, source, state.target);
  // One that has started is allowed to go on.
  if (!withoutRejections(state.records).length) yield* checkLimits(r);
  if (!options.paused)
    return yield* fault(
      table,
      `Pause all writes to ${table}, also through views, and wait for running inserts. Then confirm with --ingestion-paused. ${keepPaused(r)}`,
    );
  yield* checkQuiet(r, copy.content);
  yield* journal.prepare;
  if (action === "resume")
    for (const { attempt } of waiting)
      yield* append(job + ".resume", "pause", attempt);
  const db = yield* Database;
  const began = performance.now();
  let completed = state.completed;
  let sent = 0;
  const copyBatch = Effect.fn("Rebuild.copyBatch")(function* (b: Detail) {
    const { sql, verify } = copy.batches[b.index]!;
    const path = job + "/" + writePath(b.index);
    if (b.phase === "pending" || b.phase === "rejected") {
      const attempt = boundAttempt(sql);
      const event = { path, digest, attempt };
      const started = performance.now();
      yield* startAttempt(journal, event);
      yield* checkOtherRuns(id, job, journal, event);
      // Every later batch relies on this one. See the design notes.
      if (!sent++) yield* checkMigrations(id, events, journal, event);
      const grant = yield* db.command(sql, attempt).pipe(
        Effect.as(undefined),
        Effect.catch((error) => {
          const grant = rejectedGrant(error, r.fresh, true);
          return grant === undefined
            ? Effect.fail(error)
            : Effect.succeed(grant);
        }),
        Effect.tap((grant) =>
          append(path, grant ? "failed" : "succeeded", attempt, started),
        ),
        Effect.mapError((error) =>
          fault(
            table,
            `Unknown outcome for batch ${b.index} (${attempt}).${stoppedBy(error)} It is not sent again. When the insert has ended, run clickbox rebuild resolve ${table}. ${keepPaused(r)}`,
          ),
        ),
      );
      if (grant)
        return yield* fault(
          table,
          `ClickHouse rejected batch ${b.index}. Grant ${grant}, then run the copy again. ${keepPaused(r)}`,
        );
    }
    const started = performance.now();
    const ok = verified(yield* db.rows(verify));
    yield* append(
      job + "/" + checkPath(b.index),
      ok ? "verified" : "failed",
      undefined,
      started,
    );
    if (!ok)
      return yield* fault(
        table,
        `Batch ${b.index} is not the same in both tables. Make sure that writes are paused. ${again(r)}`,
      );
    completed++;
    options.report?.(
      `Batch ${b.index} verified · ${completed}/${copy.batches.length} · ${Math.round((performance.now() - began) / 1000)}s elapsed`,
    );
  });
  const left = batches.filter((b) => b.phase !== "verified");
  for (const b of left.slice(0, limit)) {
    const now = yield* journal.read;
    // A restart can have made this table after the first read.
    if (openRestarts(r, now).length)
      return yield* fault(r.fresh, lostRestart(r));
    if (now.filter((e) => e.path === job + ".pause").length > pauses)
      return result({ state: "paused", completed }, keepPaused(r));
    // An interrupted run would lose the outcome of its insert.
    yield* Effect.uninterruptible(copyBatch(b));
  }
  if (completed < copy.batches.length)
    return result({ state: "paused", completed }, keepPaused(r));
  // Read before the comparison: any later write to the copy shows at the swap.
  const target = yield* contentOf(r.fresh);
  if (target.mutating || target.patched)
    return yield* fault(
      r.fresh,
      `Something else is changing this table. Wait until its mutations are done and its lightweight updates are merged, then run the copy again. ${keepPaused(r)}`,
    );
  yield* checkAllRows(r, table);
  const same = verified(yield* db.rows(copy.verify));
  yield* checkAllRows(r, table);
  if (!same)
    return yield* fault(
      table,
      `The tables do not have the same rows. Make sure that writes are paused. ${again(r)}`,
    );
  if ((yield* contentOf(table)).digest !== copy.content.digest)
    return yield* fault(
      table,
      `This table was written to during the copy. Pause writes. ${again(r)}`,
    );
  yield* append(
    job + "/verified",
    "verified",
    crypto.randomUUID() + ":" + target.digest,
  );
  yield* notGivenUp;
  return result({ state: "verified", completed }, swap);
});

type Picked = Effect.Success<ReturnType<typeof pick>>;
// The new table that the migrations created, whatever has its name now.
const trackedTable = Effect.fn("Rebuild.tracked")(function* ({
  r,
  applied,
  events,
}: Picked) {
  const recorded = yield* recordedIdentities(applied, events);
  const uuid = recorded.get(r.fresh);
  if (!uuid)
    return yield* fault(r.fresh, "The journal has no identity of this table.");
  return { uuid, source: recorded.get(r.table) };
});

// Nothing on the server can prove that a statement will not arrive any more, so
// only the user can say that a restart has ended.
const settleRestarts = Effect.fn("Rebuild.settleRestarts")(function* (
  id: string,
  r: Rebuild,
  open: readonly Event[],
  confirm?: string,
) {
  const answer = (state: string, next: string, confirmation?: string) => ({
    table: r.table,
    state,
    completed: 0,
    total: 0,
    reason: undefined,
    next,
    confirmation,
  });
  for (const { attempt } of open)
    if (
      (yield* read(
        { query: Schema.String },
        "SELECT query FROM system.processes WHERE startsWith(query_id,{attempt:String})",
        { attempt },
      )).length
    )
      return yield* fault(
        r.fresh,
        "A statement of that restart is still running. Wait until system.processes no longer shows it.",
      );
  const token = hash(["ended", open.map((e) => e.attempt).sort()]).slice(0, 20);
  if (confirm !== token)
    return answer(
      "confirm",
      `A clickbox rebuild restart began and nobody recorded its end. A statement that arrives late can move or replace ${r.fresh}. Make sure that no such command is running anywhere and that no proxy still holds a request of it. Then pass --confirm ${token}.`,
      token,
    );
  for (const event of open)
    yield* jobJournal(id).append({ ...event, phase: "failed" });
  return answer("resolved", `Run clickbox rebuild status ${r.table}.`);
});

// Settles inserts whose end nobody recorded, with proof from the query log.
const resolve = Effect.fn("Rebuild.resolve")(function* (
  id: string,
  picked: Picked,
  history: readonly Event[],
  index?: number,
  confirm?: string,
) {
  const { r } = picked;
  const restarts = openRestarts(r, history);
  if (restarts.length) return yield* settleRestarts(id, r, restarts, confirm);
  const job = rebuildJob(r.migration, (yield* trackedTable(picked)).uuid);
  const records = eventsFor(history, job);
  const open = openWrites(records);
  const event =
    index === undefined
      ? open.length === 1
        ? open[0]
        : undefined
      : open.find((e) => e.path === writePath(index));
  if (!event)
    return yield* fault(
      r.table,
      open.length
        ? `Select one batch with --batch: ${open.map((e) => e.path.split("/")[2]).join(", ")}.`
        : "No insert has an unknown outcome.",
    );
  const closed = records.some((e) => e.path === "closed");
  const failed = yield* insertFailed(event.attempt);
  if (failed && !closed)
    return yield* fault(
      r.table,
      `The insert has ended with an error and can have written a part of the batch, so this copy cannot continue. ${again(r)}`,
    );
  if (!failed)
    yield* insertOutcome(event.attempt, r.fresh).pipe(
      Effect.mapError((error) =>
        fault(
          error.path,
          error.reason +
            (error.reason.startsWith("Cannot prove")
              ? orRestart(r, records)
              : ""),
        ),
      ),
    );
  // For a copy that was given up, it only matters that the insert has ended.
  yield* jobJournal(id).append({
    ...event,
    path: job + "/" + event.path,
    phase: failed ? "failed" : "succeeded",
  });
  return {
    table: r.table,
    state: "resolved",
    completed: 0,
    total: 0,
    reason: undefined,
    next: closed
      ? again(r)
      : `Run clickbox rebuild run ${r.table} --ingestion-paused to continue. ${keepPaused(r)}`,
  };
});

const asideName = (r: Rebuild, attempt: string) =>
  r.fresh + "_drop_" + attempt.slice(0, 8);
const isAside = (r: Rebuild, name: string) =>
  name.startsWith(asideName(r, "")) &&
  /^[0-9a-f]{8}$/.test(name.slice(asideName(r, "").length));
// Where the recorded table is now, if the account can see it. A UUID stays the
// same when somebody renames the table, also into another database.
const findTable = Effect.fn("Rebuild.findTable")(function* (uuid: string) {
  const [found] = yield* read(
    {
      name: DefinitionName,
      database: DefinitionName,
      here: Schema.String,
    },
    `SELECT ${definitionText("t.name")} AS name, ${definitionText("t.database")} AS database, toString(t.database = currentDatabase()) AS here FROM system.tables AS t WHERE toString(t.uuid)={uuid:String}`,
    { uuid },
  );
  return found;
});
// Gives up a copy and creates an empty table for the next one. Every step can be
// the last one before a crash, and the next `restart` continues from there. The
// argument why nothing writes to the new table is in the design notes.
const restart = Effect.fn("Rebuild.restart")(function* (
  root: string,
  id: string,
  picked: Picked,
  history: readonly Event[],
  confirm?: string,
) {
  const { r, applied, events, migrations } = picked;
  yield* checkZone(r);
  const db = yield* Database;
  const journal = jobJournal(id);
  const tracked = yield* trackedTable(picked);
  const job = rebuildJob(r.migration, tracked.uuid);
  const records = eventsFor(history, job);
  const closed = records.some((e) => e.path === "closed");
  if (openRestarts(r, history).length)
    return yield* fault(r.fresh, lostRestart(r));
  const source = yield* tableIdentity(r.table);
  const live = yield* tableUuid(r.fresh);
  // The copy must never be the table that queries use.
  if (source === tracked.uuid || (tracked.source ?? source) !== source)
    return yield* fault(
      r.table,
      "This is not the table that the migrations recorded. Nothing was dropped. Review schema diff.",
    );
  const place = yield* findTable(tracked.uuid);
  const ours = place?.here === "1" ? place.name : undefined;
  // Where a restart that did not finish has put the old copy.
  const aside = ours !== undefined && isAside(r, ours) ? ours : undefined;
  // Create nothing while the old copy has a name that Clickbox did not give it.
  // Otherwise the next restart could not tell whose table has the name.
  if (place && !aside && ours !== r.fresh) {
    const other = `${place.here === "1" ? "" : quote(place.database) + "."}${quote(place.name)}`;
    return yield* fault(
      r.fresh,
      `The unfinished copy is now called ${other}, and Clickbox did not rename it. Nothing was dropped. ${live ? `Another table has the name ${r.fresh}. Rename or drop that one first. Then` : "To continue,"} rename the copy back: RENAME TABLE ${other} TO ${r.fresh}.${closed ? ` Or drop ${other} if you do not need it.` : ""} Then run this command again.`,
    );
  }
  if (live !== tracked.uuid && !closed)
    return yield* fault(
      r.fresh,
      aside
        ? `A restart that came late has renamed this table to ${aside}. Nothing was dropped. If ${r.fresh} does not exist, rename it back: RENAME TABLE ${aside} TO ${r.fresh}.`
        : "Something other than Clickbox dropped or replaced this table. Nothing was dropped. Review schema diff.",
    );
  // A restart creates the new table only after it has dropped the old copy.
  if (live !== undefined && live !== tracked.uuid && aside)
    return yield* fault(
      r.fresh,
      `Something other than Clickbox created this table. The copy that was given up is now called ${aside}. Nothing was dropped. Rename or drop ${r.fresh}, then run this command again.`,
    );
  const done = (state: string, next: string, confirmation?: string) => ({
    table: r.table,
    state,
    completed: 0,
    total: 0,
    reason: undefined,
    next,
    confirmation,
  });
  // Nobody knows whether these have written, or still will. They can only write
  // to the old copy. Others must be settled first, see below.
  const unknown = openWrites(records).filter(isBound);
  for (const { attempt } of unknown)
    if (yield* running(attempt))
      return yield* fault(
        r.fresh,
        `An insert into this table is still running (${attempt}). Wait until it has ended, then run this command again.`,
      );
  const approved = (yield* contentOf(r.fresh)).digest;
  const token =
    live === tracked.uuid
      ? hash([
          "restart",
          job,
          approved,
          ...unknown.map((e) => e.attempt).sort(),
        ]).slice(0, 20)
      : undefined;
  if (token && confirm !== token) {
    const { rows, bytes } = yield* contentOf(r.fresh);
    return done(
      "confirm",
      `This drops ${r.fresh} with ${number(rows)} rows (${size(bytes)})${records.some((e) => e.path.startsWith("v2/insert/")) || !rows ? "" : ", which Clickbox did not copy there,"} and creates it again. ${unknown.length ? `The outcome of an earlier insert is unknown (batch ${unknown.map((e) => e.path.split("/")[2]).join(", ")}). It is not sent again, and if it still arrives, its rows can only go into the table that is dropped, not into the new one. ` : ""}${r.table} keeps all its rows. To continue, pass --confirm ${token}.`,
      token,
    );
  }
  const attempt = crypto.randomUUID();
  const record = (path: string, phase: Event["phase"], id = attempt) =>
    journal.append({
      path: job + path,
      phase,
      digest: withoutRejections(records)[0]?.digest ?? "",
      attempt: id,
    });
  yield* journal.prepare;
  // Older versions know this phase. They read it only for this job.
  if (!closed) yield* record("/closed", "accepted", crypto.randomUUID());
  // While this row has no end, no other restart, copy or swap of this rebuild
  // sends anything.
  yield* record("/restart", "started");
  let sent = false;
  // An answer from the server ends a statement. Without one it can still arrive.
  const send = (sql: string, name: string, what: string) =>
    Effect.gen(function* () {
      sent = true;
      const result = yield* Effect.result(
        db.command(sql, `${attempt}-${name}`),
      );
      if (result._tag === "Success" || serverException(result.failure))
        sent = false;
      if (result._tag === "Success") return;
      const { reason } = result.failure;
      return yield* fault(
        r.fresh,
        sent
          ? `Unknown whether ClickHouse will still ${what}. Nothing else was sent. Run clickbox rebuild resolve ${r.table}.`
          : `ClickHouse refused to ${what} (${reason}). ` +
              (reason === "TABLE_SIZE_EXCEEDS_MAX_DROP_SIZE_LIMIT"
                ? "Review the size guard max_table_size_to_drop"
                : reason === "ACCESS_DENIED"
                  ? "RENAME TABLE needs SELECT, INSERT, CREATE TABLE and DROP TABLE for both names. Grant what is missing"
                  : "Correct the cause") +
              ", then run this command again.",
      );
    });
  // Only one rename ever fills this name, and its table was checked after it.
  // SYNC frees the disk space for the next copy.
  const dropCopy = (name: string) =>
    send(`DROP TABLE ${name} SYNC`, "drop", `drop ${name}`);
  const replace = Effect.gen(function* () {
    // Read everything only now. A run, swap or restart that was not there yet
    // reads the records above, and stops.
    const now = yield* migrations.read;
    const log = yield* journal.read;
    if (openRestarts(r, log).some((e) => e.attempt !== attempt))
      return yield* fault(r.fresh, lostRestart(r));
    const pending = yield* Effect.fromResult(plan(picked.steps, now));
    if (
      !pending.includes(r.swap) ||
      newAttempts(now, new Set(events.map((e) => e.attempt)))
    )
      return yield* fault(
        r.fresh,
        "Another migrate apply has run statements since this restart began. Nothing was dropped. Check migrate status.",
      );
    const writes = openWrites(eventsFor(log, job));
    // An insert of version 0.10.0 or older could write to the new table.
    const open = writes.find((e) => !isBound(e));
    if (open)
      return yield* fault(
        r.fresh,
        `The copy is given up, but nobody recorded the end of an insert into ${r.fresh} (batch ${open.path.split("/")[2]}, ${open.attempt}). Nothing was dropped. Run clickbox rebuild resolve ${r.table}, then this command again.`,
      );
    // The approval names every insert whose outcome is unknown.
    const later = writes.find(
      (e) => !unknown.some((known) => known.attempt === e.attempt),
    );
    if (later)
      return yield* fault(
        r.fresh,
        `Another run has started an insert into this table since the approval (batch ${later.path.split("/")[2]}, ${later.attempt}). Nothing was dropped. Run this command again.`,
      );
    if (
      (yield* recordedIdentities(applied, now)).get(r.fresh) !== tracked.uuid ||
      (yield* tableUuid(r.fresh)) !== live ||
      JSON.stringify(yield* findTable(tracked.uuid)) !== JSON.stringify(place)
    )
      return yield* fault(
        r.fresh,
        "Another process replaced this table. Nothing was dropped. Run this command again.",
      );
    if (live === tracked.uuid) {
      if ((yield* contentOf(r.fresh)).digest !== approved)
        return yield* fault(
          r.fresh,
          "This table was written to since the approval. Nothing was dropped. Run this command again.",
        );
      // ClickHouse drops by name. If this process stalls here, the name can
      // belong to a table with live rows by the time the statement arrives. So
      // move the table to a name that nothing else uses, and drop it only if it
      // is ours.
      const name = asideName(r, attempt);
      yield* send(
        `RENAME TABLE ${r.fresh} TO ${name}`,
        "rename",
        `rename ${r.fresh} to ${name}`,
      );
      if ((yield* tableUuid(name)) !== tracked.uuid)
        return yield* fault(
          r.fresh,
          `Another process replaced this table right before it was renamed. Nothing was dropped. The other table is now called ${name}. Rename it back: RENAME TABLE ${name} TO ${r.fresh}.`,
        );
      yield* dropCopy(name);
    } else if (aside) yield* dropCopy(aside);
    if (live === undefined || live === tracked.uuid)
      yield* send(r.create.sql, "create", `create ${r.fresh}`);
    // Ours if it is empty and has the definition from the migration. Nothing
    // else may differ either.
    const { changes, identities } = yield* drift(applied, root, [], events);
    // In this order: a restart that has replaced the table since then has either
    // changed its UUID by now or records a revision that is not lower.
    const revision =
      1 +
      (yield* migrations.read).filter(
        (e) => e.path === r.create.path && e.phase === "identity",
      ).length;
    const uuid = yield* emptyIdentity(r.fresh);
    if (
      !uuid ||
      uuid !== identities.get(r.fresh) ||
      changes.some((c) => c.name !== r.fresh || c.change !== "replaced")
    )
      return yield* fault(
        r.fresh,
        "This table is not empty or not as the migration defines it, so it was not used for the copy. Review schema diff.",
      );
    // This row can also arrive late, and a second one with the same revision
    // makes the journal unreadable for every command.
    sent = true;
    yield* migrations
      .append({
        path: r.create.path,
        digest: r.create.digest,
        phase: "identity",
        attempt: revision + ":" + crypto.randomUUID(),
        table_ids: JSON.stringify([[r.fresh, uuid]]),
      })
      .pipe(
        Effect.tapError((error) =>
          Effect.sync(() => {
            if (error._tag === "DatabaseError" && serverException(error))
              sent = false;
          }),
        ),
        Effect.mapError(() =>
          fault(
            r.fresh,
            `${r.fresh} is empty again, but nobody knows whether Clickbox could record that. Run clickbox rebuild resolve ${r.table}.`,
          ),
        ),
      );
    sent = false;
  });
  yield* replace.pipe(
    Effect.tapError(() =>
      sent ? Effect.void : Effect.ignore(record("/restart", "failed")),
    ),
  );
  yield* record("/restart", "succeeded");
  return done(
    "restarted",
    `${r.fresh} is empty again. Run clickbox rebuild run ${r.table} --ingestion-paused to copy the rows. Writes to ${r.table} can continue until then.`,
  );
});

export const runRebuild = Effect.fn("Rebuild.run")(function* (
  root: string,
  table: string,
  action: string,
  options: RebuildOptions = {},
) {
  // A journal that is cut short would hide an open insert or swap.
  return yield* rebuildAction(root, table, action, options).pipe(
    Effect.provideService(Database, yield* safely(table)),
    Effect.provideService(ExactJournals, true),
  );
});
