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

function persistent(project?: string) {
  const journal = project ? "clickbox.migrations" : "_clickbox_migrations";
  const history = Effect.fn("Journal.read")(function* () {
    const db = yield* Database;
    if (project) {
      const [database] = yield* decodeExists(
        yield* db.rows("EXISTS DATABASE clickbox"),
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
      if (project) yield* db.command("CREATE DATABASE IF NOT EXISTS clickbox");
      yield* db.command(
        "CREATE TABLE IF NOT EXISTS " +
          journal +
          " (" +
          (project
            ? "project UUID, database_name String DEFAULT currentDatabase(), "
            : "") +
          "path String, digest String, attempt String, phase String) ENGINE = MergeTree ORDER BY (" +
          (project ? "project,database_name," : "") +
          "path,attempt)",
      );
    }),
    append: (event: Event) =>
      Effect.flatMap(Database, (db) =>
        db.append(journal, project ? { ...event, project } : event),
      ),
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
