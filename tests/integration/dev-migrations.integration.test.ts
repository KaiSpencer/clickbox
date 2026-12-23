import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem } from "effect";
import { join } from "node:path";
import { migrationChanges } from "../../packages/migrations/src/desired.ts";
import {
  settled,
  sourceOf,
  take,
  using,
} from "../../packages/cli/src/dev/files.ts";
import {
  apply,
  connected,
  desired,
} from "../../packages/cli/src/dev/schema.ts";
import { report } from "../../packages/cli/src/dev/loop.ts";
import { devServer } from "./dev-server.ts";

const events =
  "CREATE TABLE events (id UInt64, a String) ENGINE = MergeTree ORDER BY id";
const totals = "CREATE TABLE totals (id UInt64) ENGINE = MergeTree ORDER BY id";
const view = "CREATE MATERIALIZED VIEW v TO totals AS SELECT id FROM events";
const add = "ALTER TABLE events ADD COLUMN b String";
const insert = "INSERT INTO events VALUES (1, 'x')";
const steps = (...statements: string[]) =>
  statements.map((sql, i) => ({ path: `2026_m${i}/migration.sql`, sql }));
const changes = (before: string[], after: string[]) =>
  migrationChanges(steps(...before), steps(...after));

it.live(
  "statements after those that ran before run as they are",
  () =>
    Effect.gen(function* () {
      for (const [before, fresh] of [
        [[events], [add]],
        [[events], [insert]],
        [[events], [totals, view, insert]],
        [[events, insert], [insert]],
        [[events], ["ALTER TABLE events MODIFY COLUMN a String DEFAULT 'x'"]],
      ] as const)
        expect(
          yield* changes([...before], [...before, ...fresh]),
          fresh.join(),
        ).toMatchObject({ safe: true, statements: fresh });
      // Another statement in the file gives the first one other white space.
      expect(
        yield* changes(
          [events + ";\n"],
          ["-- Events\n" + events + ";", insert],
        ),
      ).toMatchObject({ safe: true, statements: [insert] });
      expect(yield* changes([events], [events])).toMatchObject({
        safe: true,
        statements: [],
      });
      expect(
        yield* changes([events, totals], [events, totals, view]),
      ).toMatchObject({
        notes: ["v: only rows inserted from now on reach it."],
      });
      // Only the local database can have these, so they are not ours to drop.
      expect(
        yield* changes(
          [events],
          [
            events,
            "DROP TABLE IF EXISTS mine",
            "ALTER TABLE events DROP COLUMN IF EXISTS mine",
            "DROP VIEW IF EXISTS mine",
            add,
          ],
        ),
      ).toMatchObject({
        safe: true,
        statements: [add],
        notes: [
          expect.stringMatching(
            /^2026_m1\/migration.sql: not run, .*DROP TABLE/,
          ),
          expect.stringMatching(
            /^2026_m2\/migration.sql: not run, .*DROP COLUMN/,
          ),
          expect.stringMatching(
            /^2026_m3\/migration.sql: not run, .*DROP VIEW/,
          ),
        ],
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "a new statement that moves rows needs a reset, even with an equal result",
  () =>
    Effect.gen(function* () {
      const other = events.replace("events", "other");
      for (const [name, before, fresh] of [
        ["drop and create", [events], ["DROP TABLE events", events]],
        [
          "swap by renames",
          [events, other],
          [
            "RENAME TABLE events TO tmp",
            "RENAME TABLE other TO events",
            "RENAME TABLE tmp TO other",
          ],
        ],
        ["exchange", [events, other], ["EXCHANGE TABLES events AND other"]],
        [
          "column dropped and added",
          [events],
          [
            "ALTER TABLE events DROP COLUMN a",
            "ALTER TABLE events ADD COLUMN a String",
          ],
        ],
        [
          "both in one statement",
          [events],
          ["ALTER TABLE events ADD COLUMN c String, DROP COLUMN a"],
        ],
        ["TTL", [events], ["ALTER TABLE events MODIFY TTL toDate(id) + 1"]],
        ["view", [events, totals, view], ["DROP VIEW v"]],
        ["type", [events], ["ALTER TABLE events MODIFY COLUMN id UInt128"]],
        [
          "view that replaces the rows of a table from before",
          [events, totals],
          [
            "CREATE MATERIALIZED VIEW r REFRESH EVERY 1 HOUR TO totals EMPTY AS SELECT id FROM events",
          ],
        ],
        [
          "type of another column",
          [events.replace("a String", "a UInt16")],
          ["ALTER TABLE events MODIFY COLUMN a UInt32"],
        ],
        [
          "setting",
          [events],
          [
            "ALTER TABLE events MODIFY SETTING non_replicated_deduplication_window = 0",
          ],
        ],
      ] as const) {
        const result = yield* changes([...before], [...before, ...fresh]);
        expect(result.safe, name).toBe(false);
        expect("statements" in result, name).toBe(false);
      }
      // A table of the same migration can have rows by now.
      const memory = "CREATE TABLE m (id UInt64) ENGINE = Memory";
      const limit = "ALTER TABLE m MODIFY SETTING max_rows_to_keep = 1";
      const migration = [
        { path: "2026_m/migration.sql#1", sql: memory },
        { path: "2026_m/migration.sql#2", sql: limit },
      ];
      expect(
        (yield* migrationChanges(migration.slice(0, 1), migration)).safe,
      ).toBe(false);
      const row = "INSERT INTO m VALUES (1)";
      const refresh = (name: string, how: string, table: string) =>
        `CREATE MATERIALIZED VIEW ${name} REFRESH EVERY 1 HOUR ${how}TO ${table} AS SELECT id FROM events`;
      // The first refresh can fill the table before the next statement.
      expect(
        yield* changes(
          [events],
          [events, memory, refresh("r", "APPEND ", "m"), limit],
        ),
      ).toMatchObject({ safe: false });
      // But each of these replaces a table that is still empty.
      expect(
        yield* changes(
          [events],
          [
            events,
            totals,
            totals.replace("totals", "others"),
            refresh("r", "", "totals"),
            refresh("s", "", "others"),
          ],
        ),
      ).toMatchObject({ safe: true });
      expect(
        yield* changes([events], [events, memory, refresh("r", "", "m")]),
      ).toMatchObject({
        safe: false,
        reasons: [expect.stringMatching(/^2026_m2/)],
      });
      // Unless the user made this table, it is as new as without IF NOT EXISTS.
      const maybe = totals.replace("TABLE", "TABLE IF NOT EXISTS");
      expect(
        yield* changes([events], [events, maybe, refresh("r", "", "totals")]),
      ).toMatchObject({
        safe: true,
        adds: [{ table: "r" }, { table: "totals" }],
      });
      expect(
        yield* changes(
          [events, totals],
          [events, totals, maybe, refresh("r", "", "totals")],
        ),
      ).toMatchObject({ safe: false });
      // What an engine does with new rows is the rule of that table.
      const bounded = memory + " SETTINGS max_rows_to_keep = 1";
      expect(
        yield* changes([events, bounded], [events, bounded, row]),
      ).toMatchObject({ safe: true, statements: [row] });
    }).pipe(Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "edited migrations count by their result and by what they do to rows",
  () =>
    Effect.gen(function* () {
      const both = events.replace("a String", "a String, b String");
      const other = events.replace("events", "other");
      const swap = [
        "RENAME TABLE events TO tmp",
        "RENAME TABLE other TO events",
        "RENAME TABLE tmp TO other",
      ];
      const rename = "ALTER TABLE events RENAME COLUMN a TO c";
      const away = "ALTER TABLE v MODIFY QUERY SELECT id FROM other";
      const more = totals.replace("totals", "more");
      const append = (empty: string) =>
        `CREATE MATERIALIZED VIEW r REFRESH EVERY 1 HOUR APPEND TO totals ${empty}AS SELECT id FROM events`;
      const cases = events.replace("a String", "true UInt8, TRUE UInt8");
      const deduplicated = " SETTINGS non_replicated_deduplication_window = 10";
      const maybe = totals.replace("TABLE", "TABLE IF NOT EXISTS");
      const refreshing = (name: string, table: string, empty = "") =>
        `CREATE MATERIALIZED VIEW ${name} REFRESH EVERY 1 HOUR TO ${table} ${empty}AS SELECT id FROM events`;
      const later =
        "ALTER TABLE r MODIFY QUERY SELECT id + 1 AS id FROM events";
      const direct = "INSERT INTO v (id) VALUES (7)";
      const standard = "ALTER TABLE events MODIFY COLUMN a String DEFAULT 'x'";
      // One of two equal statements is gone.
      expect(
        yield* changes([events, insert, insert], [events, insert]),
      ).toMatchObject({
        reasons: [expect.stringContaining("has changed or is gone")],
      });
      for (const [name, before, after, statements] of [
        ["squashed", [events, add], [both], 0],
        ["squashed beside an insert", [events, add, insert], [both, insert], 0],
        ["column added", [events, totals], [both, totals], 1],
        [
          "view after the inserts",
          [events, other, insert],
          [events, other, insert, totals, view],
          2,
        ],
        [
          "keywords in small letters",
          [events, totals, view, append("EMPTY "), insert],
          [
            events,
            totals,
            view.replace(
              "CREATE MATERIALIZED VIEW",
              "create materialized view",
            ),
            append("empty ").replace("REFRESH EVERY", "refresh every"),
            insert.replace("INSERT INTO", "insert into"),
          ],
          0,
        ],
        [
          "literals in capitals",
          [events, "INSERT INTO events VALUES (1, null), (true, 'a')"],
          [events, "INSERT INTO events VALUES (1, NULL), (TRUE, 'a')"],
          0,
        ],
        [
          "query squashed into a view that waits",
          [events, totals, append("EMPTY "), later],
          [
            events,
            totals,
            append("EMPTY ").replace("SELECT id", "SELECT id + 1 AS id"),
          ],
          0,
        ],
        [
          "query of a waiting view whose table may be older",
          [events, maybe, refreshing("r", "totals", "EMPTY ")],
          [
            events,
            maybe,
            refreshing("r", "totals", "EMPTY ").replace(
              "SELECT id",
              "SELECT id + 1 AS id",
            ),
          ],
          1,
        ],
        [
          "new view with the name of one that is gone",
          [events, totals, view.replace("VIEW v", "VIEW r"), "DROP VIEW r"],
          [
            totals,
            events,
            view.replace("VIEW v", "VIEW r"),
            "DROP VIEW r",
            append(""),
          ],
          1,
        ],
        [
          "other order of views that replace their tables",
          [
            events,
            totals,
            more,
            refreshing("r", "totals"),
            refreshing("s", "more"),
          ],
          [
            events,
            totals,
            more,
            refreshing("s", "more"),
            refreshing("r", "totals"),
          ],
          0,
        ],
        [
          "query of a view that replaces its table",
          [events, totals, append("").replace("APPEND ", "")],
          [
            events,
            totals,
            append("")
              .replace("APPEND ", "")
              .replace("SELECT id", "SELECT id + 1 AS id"),
          ],
          1,
        ],
        [
          "statement after a rename",
          [events, rename, totals],
          [events, rename, totals.replace("id UInt64", "id UInt64, n UInt8")],
          1,
        ],
      ] as const) {
        const result = yield* changes([...before], [...after]);
        expect(result, name).toMatchObject({ safe: true });
        if (result.safe)
          expect(result.statements, name).toHaveLength(statements);
      }
      for (const [name, before, after] of [
        ["insert edited", [events, insert], [events, insert + ", (2, 'y')"]],
        ["insert removed", [events, insert], [events]],
        ["insert added", [events, totals], [events, insert, totals]],
        [
          "inserts reordered",
          [events, insert, insert.replace("1", "2")],
          [events, insert.replace("1", "2"), insert],
        ],
        [
          "view before an insert",
          [events, totals, insert, view],
          [events, totals, view, insert],
        ],
        [
          "insert before the view reads another table",
          [events, totals, other, view, away, insert],
          [events, totals, other, view, insert, away],
        ],
        [
          "view before an insert into another table",
          [events, other, insert.replace("events", "other")],
          [events, other, totals, view, insert.replace("events", "other")],
        ],
        [
          "an insert into a view that writes to another table",
          [events, totals, more, view, direct, "DROP VIEW v"],
          [
            events,
            totals,
            more,
            view.replace("TO totals", "TO more"),
            direct,
            "DROP VIEW v",
          ],
        ],
        [
          "default changed before an insert",
          [events, "INSERT INTO events (id) VALUES (1)", standard],
          [events, standard, "INSERT INTO events (id) VALUES (1)"],
        ],
        [
          "column added before an insert",
          [events, "INSERT INTO events (id) VALUES (1)"],
          [both, "INSERT INTO events (id) VALUES (1)"],
        ],
        [
          "view behind a view before an insert",
          [events, totals, other, view, insert],
          [
            events,
            totals,
            other,
            view,
            "CREATE MATERIALIZED VIEW w TO other AS SELECT id, 'x' AS a FROM totals",
            insert,
          ],
        ],
        [
          "drop and create",
          [events, totals],
          [
            "CREATE TABLE events (id UInt64) ENGINE = MergeTree ORDER BY id",
            "DROP TABLE events",
            events,
            totals,
          ],
        ],
        [
          "column dropped and added",
          [events, totals],
          [
            events,
            "ALTER TABLE events DROP COLUMN a",
            "ALTER TABLE events ADD COLUMN a String",
            totals,
          ],
        ],
        ["swapped", [events, other, totals], [events, other, ...swap, totals]],
        ["swap removed", [events, other, ...swap], [events, other]],
        [
          "exchange",
          [events, other, totals],
          [events, other, "EXCHANGE TABLES events AND other", totals],
        ],
        [
          "view that now runs at once",
          [events, totals, insert, append("EMPTY ")],
          [events, totals, insert, append("")],
        ],
        [
          "query squashed into a view that ran at once",
          [events, totals, append(""), later],
          [
            events,
            totals,
            append("").replace("SELECT id", "SELECT id + 1 AS id"),
          ],
        ],
        [
          "column before a view that ran at once",
          [events, totals, append("")],
          [both, totals, append("")],
        ],
        [
          "view that replaces its table and now waits",
          [events, totals, append("").replace("APPEND ", "")],
          [events, totals, append("EMPTY ").replace("APPEND ", "")],
        ],
        [
          "first of two views that replace a table now waits",
          [
            events,
            totals,
            refreshing("r", "totals"),
            "DROP VIEW r",
            refreshing("r", "totals"),
          ],
          [
            events,
            totals,
            refreshing("r", "totals", "EMPTY "),
            "DROP VIEW r",
            refreshing("r", "totals"),
          ],
        ],
        [
          "view that ran at once and was created again",
          [events, totals, append(""), "DROP VIEW r", append("EMPTY ")],
          [events, totals, append("EMPTY "), "DROP VIEW r", append("EMPTY ")],
        ],
        [
          "insert into a column whose name differs in case",
          [cases, "INSERT INTO events (id, true) VALUES (1, 2)"],
          [cases, "INSERT INTO events (id, TRUE) VALUES (1, 2)"],
        ],
        ["setting added to a table", [events], [events + deduplicated]],
        ["setting removed from a table", [events + deduplicated], [events]],
        [
          "view that now waits",
          [events, totals, append("")],
          [events, totals, append("EMPTY ")],
        ],
        [
          "schedule before an insert",
          [events, totals, append("EMPTY "), insert],
          [
            events,
            totals,
            append("EMPTY ").replace("1 HOUR", "2 HOUR"),
            insert,
          ],
        ],
        ["type", [events], [events.replace("a String", "a UInt8")]],
        ["table removed", [events, totals], [events]],
      ] as const) {
        const result = yield* changes([...before], [...after]);
        expect(result.safe, name).toBe(false);
        expect("reasons" in result && result.reasons, name).not.toEqual([]);
      }
      // A squash puts the same statement in the file that creates the table.
      const table = (columns: string, engine: string) =>
        `CREATE TABLE m (${columns}) ENGINE = ${engine}`;
      const ten = "ALTER TABLE m MODIFY SETTING max_rows_to_keep = 10";
      const replacing =
        "CREATE MATERIALIZED VIEW r REFRESH EVERY 1 HOUR TO m EMPTY AS SELECT id, 'x' AS n FROM events";
      for (const [last, engine] of [
        [ten, "Memory"],
        [replacing, "MergeTree ORDER BY id"],
      ] as const)
        expect(
          yield* migrationChanges(
            steps(
              events,
              table("id UInt64", engine),
              "ALTER TABLE m ADD COLUMN n String",
              last,
            ),
            [
              ...steps(events),
              {
                path: "2026_n/migration.sql#1",
                sql: table("id UInt64, n String", engine),
              },
              { path: "2026_n/migration.sql#2", sql: last },
            ],
          ),
          last,
        ).toMatchObject({ safe: true, statements: [] });
      // A limit for a moment deletes rows that the same migration inserted.
      const limit = (rows: number) =>
        `ALTER TABLE m MODIFY SETTING max_rows_to_keep = ${rows}`;
      const migration = (...statements: string[]) =>
        [
          "CREATE TABLE m (id UInt64) ENGINE = Memory SETTINGS max_rows_to_keep = 0",
          "INSERT INTO m VALUES (1)",
          "INSERT INTO m VALUES (2)",
          ...statements,
        ].map((sql, i) => ({ path: "2026_m/migration.sql#" + i, sql }));
      expect(
        yield* migrationChanges(migration(limit(0)), [
          ...migration(limit(1), limit(0)),
        ]),
      ).toMatchObject({
        safe: false,
        reasons: [
          expect.stringMatching(/^2026_m\/migration.sql: .*to_keep = 1$/),
        ],
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  30_000,
);

it.live("a byte that is not UTF-8 can be in rows but not in the result", () =>
  Effect.gen(function* () {
    const byte = (hex: string) =>
      events.replace("a String", `a String DEFAULT '\\x${hex}'`);
    const row = "INSERT INTO events (id) VALUES (1)";
    const text = "ALTER TABLE events MODIFY COLUMN a String DEFAULT 'x'";
    expect(
      yield* changes([byte("FF"), row, text], [byte("FE"), row, text]),
    ).toMatchObject({
      safe: false,
      reasons: [expect.stringContaining("bytes that are not UTF-8: " + row)],
    });
    // A new statement runs as written, so nothing is compared.
    const add = "ALTER TABLE events ADD COLUMN b String DEFAULT '\\xFF'";
    expect(yield* changes([events], [events, add])).toMatchObject({
      safe: true,
      statements: [add],
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "a new view that a later migration changed still runs at once",
  () =>
    Effect.gen(function* () {
      const both = events.replace("a String", "a String, b String");
      const query =
        "ALTER TABLE r MODIFY QUERY SELECT id + 1 AS id FROM events";
      for (const [empty, waits] of [
        ["", false],
        ["EMPTY ", true],
      ] as const) {
        const result = yield* changes(
          [events, totals],
          [
            both,
            totals,
            `CREATE MATERIALIZED VIEW r REFRESH EVERY 1 HOUR APPEND TO totals ${empty}AS SELECT id FROM events`,
            query,
          ],
        );
        expect(result).toMatchObject({ safe: true });
        const created =
          "statements" in result &&
          result.statements.find((s) => s.includes("MATERIALIZED VIEW"));
        expect(created).toContain("id + 1");
        expect(String(created).includes("EMPTY")).toBe(waits);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  20_000,
);

const project = Effect.fn(function* (files: Record<string, string>) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped();
  for (const [name, text] of Object.entries(files)) {
    yield* fs.makeDirectory(join(root, name, ".."), { recursive: true });
    yield* fs.writeFileString(join(root, name), text);
  }
  return { fs, root, migrations: join(root, "migrations") };
});
const first = "migrations/20260101000000_events/migration.sql";
it.live("views run without any clause on who runs them", () =>
  Effect.gen(function* () {
    for (const clause of [
      "DEFINER = CURRENT_USER SQL SECURITY DEFINER",
      "SQL SECURITY DEFINER",
      "DEFINER = someone SQL SECURITY DEFINER",
      "SQL SECURITY NONE",
    ]) {
      const { migrations } = yield* project({
        [first]: [events, totals, view.replace(" AS ", ` ${clause} AS `)].join(
          ";",
        ),
      });
      const wanted = yield* desired(migrations, "migrations").pipe(
        using(take(migrations, "migrations")),
      );
      expect(wanted.statements.at(-1)!.sql, clause).toBe(view);
      expect(wanted.notes, clause).toEqual([
        "v: runs without its DEFINER or SQL SECURITY clause",
      ]);
    }
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

const second = "migrations/20260102000000_more";

it.live(
  "a round reads migrations from its copy, and only these",
  () =>
    Effect.gen(function* () {
      const { fs, root, migrations } = yield* project({
        [first]: "-- events\n" + events + ";\n" + insert + ";\n",
        [second + "/001_view.sql"]: totals + ";" + view,
        [second + "/002_gone.sql"]:
          "CREATE TABLE gone (id UInt64) ENGINE = Memory; DROP TABLE gone",
        [second + "/requires.json"]: '{"backfill":"job"}',
        "migrations/README.md": "",
        "migrations/.clickbox.json": "{}",
      });
      const copy = yield* settled(migrations, "migrations");
      yield* fs.remove(join(root, second), { recursive: true });
      const wanted = yield* desired(migrations, "migrations").pipe(using(copy));
      expect(wanted.statements.map((s) => s.sql.split(" (")[0])).toEqual([
        "CREATE TABLE events",
        expect.stringContaining("INSERT INTO events VALUES"),
        "CREATE TABLE totals",
        expect.stringContaining("CREATE MATERIALIZED VIEW v"),
        "CREATE TABLE gone",
        "DROP TABLE gone",
      ]);
      expect(wanted).toMatchObject({
        objects: 3,
        tables: ["events", "totals"],
        notes: [
          "20260102000000_more: its backfill job does not run here, so tables can lack rows",
        ],
      });
      expect(take(migrations, "migrations").key).not.toBe(copy.key);
    }).pipe(Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "schema/ wins if it exists, and a session keeps its source",
  () =>
    Effect.gen(function* () {
      const { fs, root, migrations } = yield* project({ [first]: events });
      expect(sourceOf(migrations)).toBe("migrations");
      expect(sourceOf(join(root, "missing"))).toBe("schema");
      const copy = take(migrations, "migrations");
      yield* fs.makeDirectory(join(root, "schema"));
      // An empty directory counts for every other command too.
      expect(sourceOf(migrations)).toBe("schema");
      const later = take(migrations, "migrations");
      expect(later.key).not.toBe(copy.key);
      const failure = yield* desired(migrations, "migrations").pipe(
        using(later),
        Effect.flip,
      );
      expect(String(failure)).toContain("Restart clickbox dev to use schema/");
      expect(
        String(
          yield* desired(migrations).pipe(using(take(migrations)), Effect.flip),
        ),
      ).toContain("Refusing to infer deletions");
      yield* fs.remove(join(root, "schema"), { recursive: true });
      expect(
        String(
          yield* desired(migrations).pipe(using(take(migrations)), Effect.flip),
        ),
      ).toContain("restart clickbox dev to use migrations/");
      // Without migrations either, there is no schema/ to switch to.
      yield* fs.rename(migrations, join(root, "moved"));
      const without = take(migrations, "migrations");
      expect(without.switched).toBe(undefined);
      yield* fs.makeDirectory(join(root, "schema"));
      expect(take(migrations, "migrations").switched).toContain("schema/ now");
      yield* fs.remove(join(root, "schema"), { recursive: true });
      yield* fs.rename(join(root, "moved"), migrations);
      // They are back on the disk, but not in this copy.
      yield* desired(migrations, "migrations").pipe(
        using(without),
        Effect.flip,
      );
      // Migrations in a directory of that name have nothing beside them.
      yield* fs.rename(migrations, join(root, "schema"));
      expect(sourceOf(join(root, "schema"))).toBe("migrations");
    }).pipe(Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "a start compares the other source with what the database holds",
  () =>
    Effect.gen(function* () {
      const start = Effect.fn(function* (
        before: string[],
        after: string[],
        source: "schema" | "migrations",
      ) {
        const { server, writes } = yield* devServer(
          "/project",
          steps(...before),
          (_, answer) => answer(),
        );
        const outcome = yield* apply(
          server,
          { statements: steps(...after), notes: [], tables: [], source },
          "keep",
          () => true,
        ).pipe(connected(server));
        return { is: outcome.is, writes };
      });
      const both = events.replace("a String", "a String, b String");
      const same = { is: "altered", writes: ["INSERT INTO"] };
      // The rows of an INSERT stay when schema/ takes over.
      expect(yield* start([events, add, insert], [both], "schema")).toEqual(
        same,
      );
      expect(yield* start([both], [events, add], "migrations")).toEqual(same);
      const risky = { is: "risky", writes: [] };
      expect(yield* start([both], [events, add, insert], "migrations")).toEqual(
        { is: "risky", writes: [] },
      );
      expect(yield* start([events, add], [events], "schema")).toEqual(risky);
      expect(yield* start([events], [events, insert], "migrations")).toEqual({
        is: "altered",
        writes: ["INSERT INTO", "INSERT INTO", "INSERT INTO"],
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "an INSERT never runs twice after a time with schema/",
  () =>
    Effect.gen(function* () {
      const { server, loads, history } = yield* devServer(
        "/project",
        steps(events, insert),
        (_, answer) => answer(),
      );
      const start = (source: "schema" | "migrations", ...after: string[]) =>
        apply(
          server,
          { statements: steps(...after), notes: [], tables: [], source },
          "keep",
          () => true,
        ).pipe(connected(server));
      expect(yield* start("schema", events)).toMatchObject({ is: "altered" });
      expect(yield* start("migrations", events, insert)).toMatchObject({
        is: "risky",
        reasons: [expect.stringContaining("add the same rows again")],
      });
      // Nor after other changes in between.
      expect(yield* start("schema", events, totals)).toMatchObject({
        is: "altered",
      });
      expect(yield* start("migrations", events, totals, add)).toMatchObject({
        is: "altered",
      });
      expect(
        yield* start("migrations", events, totals, add, insert),
      ).toMatchObject({ is: "risky" });
      expect(loads).toEqual([]);
      // Another table never got those rows.
      const more = insert.replace("events", "other");
      const other = events.replace("events", "other");
      expect(
        yield* start("migrations", events, totals, add, other, more),
      ).toMatchObject({ is: "altered" });
      expect(loads.splice(0)).toHaveLength(1);
      // A reset deletes those rows, so it also forgets them.
      yield* apply(
        server,
        {
          statements: steps(events),
          notes: [],
          tables: [],
          source: "migrations",
        },
        "reset",
        () => true,
      ).pipe(connected(server));
      expect(history.at(-1)!.statements).not.toContain("INSERT");
      expect(yield* start("migrations", events, insert)).toMatchObject({
        is: "altered",
      });
      expect(loads).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "rows of an earlier INSERT are also found after a rename or behind a view",
  () =>
    Effect.gen(function* () {
      const other = events.replace("events", "other");
      const direct = "INSERT INTO totals VALUES (1)";
      for (const [before, schema, after] of [
        [
          [events, insert, "RENAME TABLE events TO other"],
          [other],
          [other, insert.replace("events", "other")],
        ],
        [
          [events, totals, view, insert],
          [events, totals, view],
          [events, totals, view, direct],
        ],
        // A new view could bring the same rows back.
        [
          [events, totals, "INSERT INTO totals VALUES (1)"],
          [events, totals],
          [events, totals, view, insert],
        ],
      ] as const) {
        const { server, loads } = yield* devServer(
          "/project",
          steps(...before),
          (_, answer) => answer(),
        );
        const start = (
          source: "schema" | "migrations",
          statements: readonly string[],
        ) =>
          apply(
            server,
            {
              statements: steps(...statements),
              notes: [],
              tables: [],
              source,
            },
            "keep",
            () => true,
          ).pipe(connected(server));
        expect(yield* start("schema", schema)).toMatchObject({ is: "altered" });
        expect(yield* start("migrations", after)).toMatchObject({
          is: "risky",
          reasons: [expect.stringContaining("add the same rows again")],
        });
        expect(loads).toEqual([]);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "nothing new is taken for a table or column that the user made",
  () =>
    Effect.gen(function* () {
      const { server, writes, columns } = yield* devServer(
        "/project",
        steps(events),
        (_, answer) => answer(),
      );
      columns.push(
        { table: "events", name: "id", type: "UInt64" },
        { table: "events", name: "x", type: "UInt16" },
        { table: "mine", name: "id", type: "UInt64" },
      );
      const mine = totals.replace("TABLE totals", "TABLE IF NOT EXISTS mine");
      const start = (source: "schema" | "migrations", ...after: string[]) =>
        apply(
          server,
          { statements: steps(...after), notes: [], tables: [], source },
          "keep",
          () => true,
        ).pipe(connected(server));
      const column = "ALTER TABLE events ADD COLUMN IF NOT EXISTS x UInt8";
      const narrow = "ALTER TABLE events MODIFY COLUMN x UInt8 DEFAULT 2";
      expect(
        yield* start("migrations", events, column, narrow, mine),
      ).toMatchObject({
        is: "risky",
        reasons: [
          expect.stringMatching(/^mine: this already exists here/),
          expect.stringMatching(/^events\.x: this already exists here/),
        ],
      });
      expect(
        yield* start("schema", events.replace("a String", "a String, x UInt8")),
      ).toMatchObject({ is: "risky" });
      expect(writes).toEqual([]);
      columns.splice(1);
      expect(
        yield* start("migrations", events, column, narrow, mine),
      ).toMatchObject({ is: "altered" });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "a column of the user also blocks a Nested one of that name",
  () =>
    Effect.gen(function* () {
      const nested = "ALTER TABLE events ADD COLUMN IF NOT EXISTS";
      const dotted = events.replace("a String", "`x.b` Array(UInt8)");
      for (const [before, there, fresh, is] of [
        [events, "x.a", nested + " x UInt8", "risky"],
        [events, "x.b", nested + " x Nested(a UInt8)", "risky"],
        [events, "x", nested + " x Nested(a UInt8)", "risky"],
        [dotted, "x.a.c", nested + " `x.a` Array(UInt8)", "risky"],
        // ClickHouse creates the new column beside each of these.
        [events, "x", nested + " `x.a` Array(UInt8)", "altered"],
        [events, "x.b", nested + " `x.a` Array(UInt8)", "altered"],
        [dotted, "x.b", nested + " `x.a` Array(UInt8)", "altered"],
        [events, "xx.a", nested + " x UInt8", "altered"],
        // The first one takes the name of the second.
        [
          events,
          "x.b",
          [nested + " `x.a` Array(UInt8)", nested + " x UInt8"],
          "altered",
        ],
        [
          events,
          "x.b",
          [nested + " x Nested(a UInt8)", nested + " `x.c` Array(UInt8)"],
          "risky",
        ],
      ] as const) {
        const { server, columns } = yield* devServer(
          "/project",
          steps(before),
          (_, answer) => answer(),
        );
        columns.push({ table: "events", name: there, type: "Array(UInt8)" });
        const outcome = yield* apply(
          server,
          {
            statements: steps(before, ...[fresh].flat()),
            notes: [],
            tables: [],
            source: "migrations",
          },
          "keep",
          () => true,
        ).pipe(connected(server));
        expect(outcome, there + ": " + fresh).toMatchObject({ is });
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  20_000,
);

it.live("a reset for a migration says that it is only about local rows", () =>
  Effect.gen(function* () {
    const said: string[] = [];
    const { error } = console;
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        console.error = (line: string) => void said.push(line);
      }),
      () => Effect.sync(() => void (console.error = error)),
    );
    const says = Effect.fn(function* (
      source: "schema" | "migrations",
      ...reasons: string[]
    ) {
      said.length = 0;
      yield* report(
        { is: "reset", reasons, seeded: [] },
        { statements: [], notes: [], tables: [], source },
      );
      return said.join("\n").includes("clickbox migrate plan");
    });
    expect(yield* says("migrations", "events: rows can change")).toBe(true);
    expect(yield* says("schema", "events: rows can change")).toBe(false);
    // The user asked for this one.
    expect(yield* says("migrations")).toBe(false);
  }).pipe(Effect.scoped),
);

it.live(
  "a new default never changes a type that the user gave a column",
  () =>
    Effect.gen(function* () {
      const table = events.replace("a String", "a UInt8");
      const standard = "ALTER TABLE events MODIFY COLUMN a UInt8 DEFAULT 2";
      const { server, writes, columns } = yield* devServer(
        "/project",
        steps(table),
        (_, answer) => answer(),
      );
      const start = (source: "schema" | "migrations", ...after: string[]) =>
        apply(
          server,
          { statements: steps(...after), notes: [], tables: [], source },
          "keep",
          () => true,
        ).pipe(connected(server));
      const edited = table.replace("a UInt8", "a UInt8 DEFAULT 2");
      const a = { table: "events", name: "a", type: "UInt16" };
      columns.push({ table: "events", name: "id", type: "UInt64" }, a);
      for (const outcome of [
        yield* start("migrations", table, standard),
        yield* start("schema", edited),
      ])
        expect(outcome).toMatchObject({
          is: "risky",
          reasons: [
            expect.stringMatching(
              /^events\.a: this has the type UInt16 here, .* made it UInt8/,
            ),
          ],
        });
      expect(writes).toEqual([]);
      // Another change does not touch that column.
      expect(yield* start("migrations", table, add)).toMatchObject({
        is: "altered",
      });
      // Nor does a statement that does not repeat the type.
      const without = yield* migrationChanges(
        steps(table, standard),
        steps(
          table,
          standard,
          "ALTER TABLE events MODIFY COLUMN a REMOVE DEFAULT",
        ),
      );
      expect(without).toMatchObject({ safe: true, modifies: [] });
      a.type = "UInt8";
      expect(yield* start("migrations", table, add, standard)).toMatchObject({
        is: "altered",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  20_000,
);
