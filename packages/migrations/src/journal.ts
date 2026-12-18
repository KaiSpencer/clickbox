import { Database } from "@clickbox/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Event } from "./plan.ts";

const journal = "_clickbox_migrations";
const decodeExists = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ result: Schema.Literals([0, 1]) })]),
);
const decodeEvents = Schema.decodeUnknownEffect(Schema.Array(Event));

const history = Effect.fn("Journal.read")(function* () {
  const db = yield* Database;
  const [table] = yield* decodeExists(
    yield* db.rows("EXISTS TABLE " + journal),
  );
  if (!table.result) return [];
  return yield* decodeEvents(
    yield* db.rows("SELECT path, digest, attempt, phase FROM " + journal),
  );
});

const persistent = {
  read: history(),
  prepare: Effect.gen(function* () {
    const db = yield* Database;
    yield* db.command(
      "CREATE TABLE IF NOT EXISTS " +
        journal +
        " (path String, digest String, attempt String, phase String) ENGINE = MergeTree ORDER BY (path,attempt)",
    );
  }),
  append: (event: Event) =>
    Effect.flatMap(Database, (db) => db.append(journal, event)),
};

export class MigrationJournal extends Context.Service<
  MigrationJournal,
  typeof persistent
>()("@clickbox/MigrationJournal") {
  static clickhouse = Layer.succeed(MigrationJournal)(persistent);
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
