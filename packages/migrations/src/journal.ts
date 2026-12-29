import { Database } from "@clickbox/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { fault, type InvalidMigration } from "./changes.ts";
import { Event } from "./plan.ts";
import { filterColumn, refuseFilter, unfiltered } from "./settings.ts";

const decodeExists = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ result: Schema.Literals([0, 1]) })]),
);
const decodeVisibility = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      total: Schema.NullOr(Schema.String),
      result: Schema.Literals([0, 1]),
    }),
  ),
);
const decodeHistory = Schema.decodeUnknownEffect(
  Schema.Struct({
    n: Schema.String,
    whole: Schema.optional(Schema.Literals([0, 1])),
    events: Schema.Array(Schema.Array(Schema.String)),
  }),
);
const decodeNames = Schema.decodeUnknownEffect(
  Schema.Struct({ names: Schema.Array(Schema.String) }),
);
const decodeEvents = Schema.decodeUnknownEffect(Schema.Array(Event));

export const consistent = " SETTINGS select_sequential_consistency = 1";
export const JournalName = Context.Reference<string>("clickbox/JournalName", {
  defaultValue: () => "clickbox.migrations",
});
// One definition of both journal layouts. Project journals (and backfill
// journals) lead with the project key; the legacy per-database journal does not.
const projectKey = [
  ["project", "UUID"],
  ["database_name", "String DEFAULT currentDatabase()"],
] as const;
const eventColumns = [
  ["path", "String"],
  ["digest", "String"],
  ["attempt", "String"],
  ["phase", "String"],
  ["recorded_at", "DateTime64(3) DEFAULT now64(3)"],
  ["checksum_version", "UInt8 DEFAULT 1"],
  ["query_id", "String ALIAS attempt"],
  ["duration_ms", "Nullable(UInt64)"],
] as const;
export const journalColumns = {
  project: [...projectKey, ...eventColumns, ["table_ids", "String"]],
  legacy: eventColumns,
} as const;
export const journalOrder = {
  project: ["project", "database_name", "path", "attempt"],
  legacy: ["path", "attempt"],
} as const;
export const journalDdl = (
  table: string,
  layout: keyof typeof journalColumns,
  engine = "MergeTree",
) =>
  "CREATE TABLE IF NOT EXISTS " +
  table +
  " (" +
  journalColumns[layout]
    .map(([column, type]) => column + " " + type)
    .join(", ") +
  ") ENGINE = " +
  engine +
  " ORDER BY (" +
  journalOrder[layout].join(",") +
  ")";
export const backfillTable = (journal: string) =>
  journal === "clickbox.migrations"
    ? "clickbox.backfills"
    : journal + "_backfills";
// Rows that arrive during the check below can make up for a hidden one. Around a
// rebuild or a swap, only equal numbers are good enough.
export const ExactJournals = Context.Reference<boolean>(
  "clickbox/ExactJournals",
  { defaultValue: () => false },
);
// Checks the servers that share a history, and gives how many must confirm the
// next row. Then the next command reads it on any of them. See cluster.ts.
export const JournalReplicas = Context.Reference<
  | ((
      path: string,
    ) => Effect.Effect<number, InvalidMigration | Schema.SchemaError, Database>)
  | undefined
>("clickbox/JournalReplicas", { defaultValue: () => undefined });
// Whether servers share this history. One that joined just now can lack rows, and
// select_sequential_consistency does not see that if no quorum wrote them.
export const SharedJournal = Context.Reference<boolean>(
  "clickbox/SharedJournal",
  { defaultValue: () => false },
);
// A row policy can hide rows of a journal without an error.
export const checkVisible = Effect.fn("Journal.checkVisible")(function* (
  journal: string,
) {
  const db = yield* Database;
  // Compare the whole append-only journal, before filtering by project.
  // A concurrent append can land between the count and total_rows. Recheck a
  // mismatch against the first total: every row it covers existed before the
  // second count started, so later appends cannot fail the recheck.
  const exact = yield* ExactJournals;
  let earlier: string | undefined;
  for (let tries = 1; ; tries++) {
    const [check] = yield* decodeVisibility(
      yield* db.rows(
        "WITH (SELECT count() FROM " +
          journal +
          ") AS visible SELECT toString(total_rows) AS total, toUInt8(ifNull(" +
          (earlier === undefined
            ? "total_rows = visible"
            : "visible >= {earlier:UInt64}") +
          ", 0)) AS result FROM system.tables WHERE database = " +
          (journal.includes(".") ? "{db:String}" : "currentDatabase()") +
          " AND name = {table:String}" +
          consistent,
        {
          db: journal.split(".")[0]!,
          table: journal.split(".").at(-1)!,
          ...(earlier === undefined ? {} : { earlier }),
        },
      ),
    );
    if (check?.result) break;
    if (exact && check?.total && tries < 20) {
      yield* Effect.sleep("50 millis");
      continue;
    }
    if (exact || earlier !== undefined || !check?.total)
      return yield* fault(
        journal,
        "Cannot verify complete journal visibility. Check SELECT grants, row policies and system.tables.total_rows before retrying.",
      );
    earlier = check.total;
  }
});
function persistent(project?: string, jobs = false) {
  const name = Effect.map(JournalName, (value) =>
    jobs ? backfillTable(value) : project ? value : "_clickbox_migrations",
  );
  // Each persistent journal is scoped to one command and target.
  let layout: Set<string> | undefined;
  // The first statement must not be sent if the history cannot be read after it.
  const nothing = Effect.gen(function* () {
    yield* refuseFilter(yield* Database, yield* name);
    return [];
  });
  const history = Effect.fn("Journal.read")(function* () {
    const db = yield* Database;
    const journal = yield* name;
    const shared = yield* SharedJournal;
    const late = fault(
      journal,
      "This server does not have the whole migration history yet. Wait until system.replication_queue has no entries for this table, then try again.",
    );
    // A server that joined just now can lack the table itself. So look at this
    // before it: without anything left to run, a missing table does not exist.
    if (shared) {
      const behind = db.rows(
        "SELECT name FROM system.databases WHERE name={db:String} AND engine='Replicated' AND name NOT IN (SELECT database FROM system.database_replicas WHERE log_ptr>=max_log_ptr AND NOT is_readonly AND NOT is_session_expired)",
        { db: journal.split(".")[0]! },
      );
      for (let tries = 1; (yield* behind).length; tries++) {
        if (tries === 20) return yield* late;
        yield* Effect.sleep("250 millis");
      }
    }
    if (project) {
      const [database] = yield* decodeExists(
        yield* db.rows("EXISTS DATABASE " + journal.split(".")[0]),
      );
      if (!database.result) return yield* nothing;
    }
    const [table] = yield* decodeExists(
      yield* db.rows("EXISTS TABLE " + journal),
    );
    if (!table.result) return yield* nothing;
    const scope = project
      ? " WHERE project = {id:UUID} AND database_name = currentDatabase()"
      : "";
    // In the same query, because behind a load balancer another server could
    // answer the next one. ClickHouse runs this part first. A journal that is
    // not replicated passes, and cluster.ts refuses it.
    const whole = shared
      ? `(SELECT toUInt8(ifNull((SELECT engine FROM system.tables WHERE database={db:String} AND name={table:String}) NOT LIKE 'Replicated%', 0) OR (count()=1 AND countIf(is_readonly OR inserts_in_queue>0 OR (log_max_index>0 AND log_pointer<=log_max_index))=0)) FROM system.replicas WHERE database={db:String} AND table={table:String}) AS whole, `
      : "";
    let timing = false;
    let visible: Effect.Effect<
      void,
      Effect.Error<ReturnType<typeof checkVisible>>
    > = Effect.void;
    const look = unfiltered(
      journal,
      Effect.gen(function* () {
        // A filter can also spoil this check. So it only counts if the history
        // below shows that there was none.
        visible = Effect.fromResult(
          yield* Effect.result(checkVisible(journal)),
        );
        timing =
          jobs &&
          (yield* db.rows(
            "SELECT 1 FROM system.columns WHERE database={db:String} AND table={table:String} AND name='duration_ms'",
            { db: journal.split(".")[0]!, table: journal.split(".").at(-1)! },
          )).length > 0;
        // Cloud replicas may lag behind an acknowledged append. Read the latest.
        // One row with everything, because a filter can take single rows out of a
        // result without an error.
        return yield* db.rows(
          `SELECT ${filterColumn}, ${whole}toString(count()) AS n, groupArray(array(path, digest, attempt, phase, ` +
            (timing ? "ifNull(toString(duration_ms), '0')" : "''") +
            ", COLUMNS('^table_ids$'))) AS events FROM " +
            journal +
            scope +
            consistent,
          {
            ...(project ? { id: project } : {}),
            ...(shared
              ? {
                  db: journal.split(".")[0]!,
                  table: journal.split(".").at(-1)!,
                }
              : {}),
          },
        );
      }),
    );
    let found = yield* Effect.flatMap(look, decodeHistory);
    // Another server can have written a row right now.
    for (let tries = 1; shared && !found.whole && tries < 20; tries++) {
      yield* Effect.sleep("250 millis");
      found = yield* Effect.flatMap(look, decodeHistory);
    }
    yield* visible;
    if (shared && !found.whole) return yield* late;
    if (found.events.length !== Number(found.n))
      return yield* fault(
        journal,
        `ClickHouse returned only ${found.events.length} of ${found.n} rows of this history. Check the settings of your ClickHouse user.`,
      );
    const events = yield* decodeEvents(
      found.events.map(
        ([path, digest, attempt, phase, duration_ms, table_ids]) => ({
          path,
          digest,
          attempt,
          phase,
          ...(timing ? { duration_ms } : {}),
          ...(table_ids === undefined ? {} : { table_ids }),
        }),
      ),
    );
    // A policy that hid rows can be gone since, or have come since the first look.
    if (yield* ExactJournals) yield* checkVisible(journal);
    return events;
  });

  return {
    read: history(),
    prepare: Effect.gen(function* () {
      const db = yield* Database;
      const journal = yield* name;
      const database = journal.split(".")[0]!;
      // cluster.ts has checked its database, which only a person can create.
      const check = yield* JournalReplicas;
      if (check) {
        yield* check(journal);
        return yield* db.command(
          journalDdl(journal, "project", "ReplicatedMergeTree"),
        );
      }
      if (project && database === "clickbox")
        yield* db.command("CREATE DATABASE IF NOT EXISTS clickbox");
      else if (project) {
        // Only the default journal database is created on first use.
        const [exists] = yield* decodeExists(
          yield* db.rows("EXISTS DATABASE " + database),
        );
        if (!exists.result)
          return yield* fault(
            journal,
            "Journal database " +
              database +
              " does not exist. Create it before the first apply.",
          );
      }
      yield* db.command(journalDdl(journal, project ? "project" : "legacy"));
    }).pipe(Effect.asVoid),
    // Journals from before the column `table_ids` do not get it, unless `identified`.
    append: (event: Event, identified = false) =>
      Effect.gen(function* () {
        const db = yield* Database;
        const journal = yield* name;
        const { duration_ms, table_ids, ...base } = event;
        const row: Record<string, string> = project
          ? { ...base, project }
          : base;
        // Keep writing older layouts without requiring ALTER privileges.
        if (duration_ms !== undefined || table_ids) {
          if (!layout || (identified && !layout.has("table_ids"))) {
            // A missing name would leave its value out of the row.
            const columns = yield* unfiltered(
              journal,
              db.rows(
                `SELECT ${filterColumn}, groupArray(name) AS names FROM system.columns WHERE database=` +
                  (journal.includes(".")
                    ? "{db:String}"
                    : "currentDatabase()") +
                  " AND table={table:String} AND name IN ('duration_ms','table_ids')",
                {
                  db: journal.split(".")[0]!,
                  table: journal.split(".").at(-1)!,
                },
              ),
            );
            layout = new Set((yield* decodeNames(columns)).names);
          }
          if (layout.has("duration_ms") && duration_ms !== undefined)
            row.duration_ms = duration_ms;
          if (layout.has("table_ids") && table_ids) row.table_ids = table_ids;
          if ((identified || event.phase === "identity") && !row.table_ids)
            return yield* fault(
              journal,
              "Missing table_ids column. Check the migration journal layout.",
            );
        }
        const check = yield* JournalReplicas;
        if (!check) return yield* db.append(journal, row);
        // Without every confirmation, the row can still be there. So its outcome
        // is unknown, and nothing may write it again.
        return yield* db.withSettings!({
          insert_quorum: String(yield* check(event.path)),
          // Less than a connection that only reads waits for an answer.
          insert_quorum_timeout: "20000",
        }).append(journal, row);
      }),
  };
}
export class MigrationJournal extends Context.Service<
  MigrationJournal,
  ReturnType<typeof persistent>
>()("@clickbox/MigrationJournal") {
  static clickhouse = (project?: string) =>
    Layer.succeed(MigrationJournal)(persistent(project));
  // One journal per temporary database. Neither survives a project rebuild.
  static memory = Layer.sync(MigrationJournal)(() => {
    const events: Event[] = [];
    return {
      read: Effect.sync(() => events.slice()),
      prepare: Effect.void,
      append: (event: Event) =>
        Effect.sync(() => {
          events.push(event);
        }),
    };
  });
}

// `append` leaves table_ids out if the journal has no such column. A rebuild
// cannot settle or restart its copy without them, so check it first.
export const recordsTables = Effect.fn("Journal.recordsTables")(function* (
  path: string,
) {
  const db = yield* Database;
  const journal = yield* JournalName;
  const columns = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ name: Schema.String })),
  )(
    yield* db.rows(
      "SELECT name FROM system.columns WHERE database={db:String} AND table={table:String}",
      {
        db: journal.split(".")[0]!,
        table: journal.split(".").at(-1)!,
      },
    ),
  );
  if (columns.some((c) => c.name === "table_ids")) return;
  // apply creates a journal that does not exist yet. One that shows no columns
  // can still exist.
  const exists = (sql: string) =>
    Effect.map(
      Effect.flatMap(db.rows(sql), decodeExists),
      ([found]) => !!found.result,
    );
  if (
    columns.length ||
    ((yield* exists("EXISTS DATABASE " + journal.split(".")[0])) &&
      (yield* exists("EXISTS TABLE " + journal)))
  )
    return yield* fault(
      path,
      `A rebuild needs the UUID of the new table in the journal. Run ALTER TABLE ${journal} ADD COLUMN IF NOT EXISTS table_ids String, make sure that this user can see the column in system.columns, then try again. Nothing was recorded or created.`,
    );
});
export const jobJournal = (id: string) => persistent(id, true);

const zero = "00000000-0000-0000-0000-000000000000";
// Approval target. Cloud replicas each have their own serverUUID() but share
// replicated table metadata, so prefer the journal table's UUID.
export const targetIdentity = Effect.fn("Journal.identity")(function* (
  project?: string,
  // Names the target while there is no journal, instead of this server.
  fallback?: string,
) {
  const db = yield* Database;
  const journal = project ? yield* JournalName : "_clickbox_migrations";
  const [row] = yield* Schema.decodeUnknownEffect(
    Schema.Tuple([
      Schema.Struct({
        server: Schema.String,
        db: Schema.String,
        journal: Schema.Array(Schema.String),
      }),
    ]),
  )(
    yield* db.rows(
      "SELECT toString(serverUUID()) AS server, currentDatabase() AS db, groupArray(toString(uuid)) AS journal FROM system.tables WHERE database=" +
        (journal.includes(".") ? "{db:String}" : "currentDatabase()") +
        " AND name={table:String}",
      { db: journal.split(".")[0]!, table: journal.split(".").at(-1)! },
    ),
  );
  const uuid = row.journal[0];
  return {
    target: uuid && uuid !== zero ? uuid : (fallback ?? row.server),
    db: row.db,
  };
});
