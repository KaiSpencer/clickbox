import { Database } from "@clickbox/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Event } from "./plan.ts";

const decodeExists = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ result: Schema.Literals([0, 1]) })]),
);
const decodeEvents = Schema.decodeUnknownEffect(Schema.Array(Event));

export const JournalName = Context.Reference<string>("clickbox/JournalName", {
  defaultValue: () => "clickbox.migrations",
});
export const backfillTable = (journal: string) =>
  journal === "clickbox.migrations"
    ? "clickbox.backfills"
    : journal + "_backfills";
function persistent(project?: string, jobs = false) {
  const name = Effect.map(JournalName, (value) =>
    jobs ? backfillTable(value) : project ? value : "_clickbox_migrations",
  );
  const history = Effect.fn("Journal.read")(function* () {
    const db = yield* Database;
    const journal = yield* name;
    if (project) {
      const [database] = yield* decodeExists(
        yield* db.rows("EXISTS DATABASE " + journal.split(".")[0]),
      );
      if (!database.result) return [];
    }
    const [table] = yield* decodeExists(
      yield* db.rows("EXISTS TABLE " + journal),
    );
    if (!table.result) return [];
    return yield* decodeEvents(
      yield* db.rows(
        "SELECT path, digest, attempt, phase FROM " +
          journal +
          (project
            ? " WHERE project = {id:UUID} AND database_name = currentDatabase()"
            : ""),
        project ? { id: project } : {},
      ),
    );
  });

  return {
    read: history(),
    prepare: Effect.gen(function* () {
      const db = yield* Database;
      const journal = yield* name;
      if (project && journal.startsWith("clickbox."))
        yield* db.command("CREATE DATABASE IF NOT EXISTS clickbox");
      yield* db.command(
        "CREATE TABLE IF NOT EXISTS " +
          journal +
          " (" +
          (project
            ? "project UUID, database_name String DEFAULT currentDatabase(), "
            : "") +
          "path String, digest String, attempt String, phase String, recorded_at DateTime64(3) DEFAULT now64(3), checksum_version UInt8 DEFAULT 1, query_id String ALIAS attempt, duration_ms Nullable(UInt64)) ENGINE = MergeTree ORDER BY (" +
          (project ? "project,database_name," : "") +
          "path,attempt)",
      );
    }),
    append: (event: Event) =>
      Effect.gen(function* () {
        const db = yield* Database;
        const journal = yield* name;
        const { duration_ms, ...base } = event;
        const row: Record<string, string> = project
          ? { ...base, project }
          : base;
        // Keep writing older journal layouts without requiring ALTER privileges.
        if (
          duration_ms !== undefined &&
          (yield* db.rows(
            "SELECT 1 FROM system.columns WHERE database=" +
              (journal.includes(".") ? "{db:String}" : "currentDatabase()") +
              " AND table={table:String} AND name='duration_ms'",
            { db: journal.split(".")[0]!, table: journal.split(".").at(-1)! },
          )).length
        )
          row.duration_ms = duration_ms;
        yield* db.append(journal, row);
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

export const jobJournal = (id: string) => persistent(id, true);
