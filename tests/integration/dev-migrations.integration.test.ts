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
  "an edit applies in place only if nothing from there on decides the rows",
  () =>
    Effect.gen(function* () {
      const both = events.replace("a String", "a String, b String");
      const other = events.replace("events", "other");
      const wide = totals.replace("id UInt64", "id UInt64, n UInt8");
      const rename = "ALTER TABLE events RENAME COLUMN a TO c";
      const query =
        "ALTER TABLE v MODIFY QUERY SELECT id + 1 AS id FROM events";
      const refresh = (how: string) =>
        `CREATE MATERIALIZED VIEW r REFRESH EVERY 1 HOUR ${how}AS SELECT id FROM events`;
      const append = refresh("APPEND TO totals ");
      for (const [name, before, after, statements] of [
        ["squashed", [events, add], [both], []],
        ["column added", [events, totals], [both, totals], [/ADD COLUMN b/]],
        [
          "comments, spaces and a semicolon",
          [events, insert],
          ["-- events\n" + events.replace(" (", "\n  ("), insert + " ;"],
          [],
        ],
        [
          "after an insert, a rename and a view with REFRESH",
          [events, insert, rename, totals, append, other],
          [
            events,
            insert,
            rename,
            totals,
            append,
            other.replace("a String", "a String, b String"),
          ],
          [/ALTER TABLE other ADD COLUMN b/],
        ],
        [
          "new view with a later query",
          [events, totals],
          [both, totals, view, query],
          [/ADD COLUMN b/, /MATERIALIZED VIEW v .*id \+ 1/],
        ],
      ] as const) {
        const result = yield* changes([...before], [...after]);
        expect(result, name).toMatchObject({
          safe: true,
          statements: statements.map((text) => expect.stringMatching(text)),
        });
      }
      const first = "is at or after the first statement that changed";
      const small = events.replace("a String", "a UInt16");
      const setting = " SETTINGS non_replicated_deduplication_window = 10";
      for (const [name, before, after, file, risk] of [
        ["edited", [events, insert], [events, insert + ", (2, 'y')"], 1],
        ["removed", [events, insert], [events], 1],
        ["added", [events, totals], [events, insert, totals], 1],
        ["after another edit", [events, insert], [both, insert], 1],
        [
          "keywords in small letters",
          [events, insert],
          [events.replace("CREATE TABLE", "create table"), insert],
          1,
        ],
        [
          "view with REFRESH that now waits",
          [events, totals, append],
          [events, totals, append.replace(" AS", " EMPTY AS")],
          2,
          "view with REFRESH",
        ],
        [
          "view that replaces its table",
          [events, totals],
          [
            events,
            wide,
            refresh("TO totals EMPTY ").replace(" id", " id, 1 AS n"),
          ],
          2,
          "view with REFRESH",
        ],
        ["rename", [events, rename], [events], 1, "RENAME COLUMN"],
        [
          "swapped tables",
          [events, other, totals],
          [
            events,
            other,
            "RENAME TABLE events TO tmp",
            "RENAME TABLE other TO events",
            "RENAME TABLE tmp TO other",
            totals,
          ],
          2,
          "RENAME TABLE",
        ],
        [
          "drop and create",
          [events, totals],
          [events, "DROP TABLE events", events, totals],
          1,
          "DROP TABLE",
        ],
        [
          "column dropped and added",
          [events, totals],
          [
            events,
            "ALTER TABLE events ADD COLUMN c String, DROP COLUMN a",
            "ALTER TABLE events DROP COLUMN c, ADD COLUMN a String",
            totals,
          ],
          1,
          "DROP COLUMN",
        ],
        [
          "type of a table from before",
          [small, totals],
          [small, "ALTER TABLE events MODIFY COLUMN a UInt32", totals],
          1,
          "MODIFY COLUMN",
        ],
        [
          "setting",
          [events, totals],
          [
            events,
            "ALTER TABLE events MODIFY SETTING max_parts_in_total = 9",
            totals,
          ],
          1,
          "MODIFY SETTING",
        ],
      ] as const) {
        expect(yield* changes([...before], [...after]), name).toMatchObject({
          safe: false,
          reasons: [
            expect.stringContaining(
              `2026_m${file}/migration.sql: this ${risk ?? "INSERT"} ${first}`,
            ),
          ],
        });
      }
      // The tables differ, and the difference is of a kind that is not safe.
      for (const [before, after, reason] of [
        [events, events + setting, /^events: this MODIFY SETTING can change/],
        [events + setting, events, /^events: this RESET SETTING can change/],
        [events, events.replace("a String", "a UInt8"), /^events/],
        [events, totals, /^events: .* lost/],
      ] as const)
        expect(yield* changes([before], [after]), after).toMatchObject({
          safe: false,
          reasons: [expect.stringMatching(reason)],
        });
      expect(
        yield* changes(
          [events],
          [events, other, "EXCHANGE TABLES events AND other"],
        ),
      ).toMatchObject({ safe: false });
    }).pipe(Effect.provide(NodeServices.layer)),
  20_000,
);

it.live("only a new statement can have bytes that are not UTF-8", () =>
  Effect.gen(function* () {
    const byte = (hex: string) =>
      events.replace("a String", `a String DEFAULT '\\x${hex}'`);
    expect(yield* changes([byte("FF")], [byte("FE")])).toMatchObject({
      safe: false,
      reasons: [expect.stringContaining("bytes that are not UTF-8")],
    });
    // It runs as written, so nothing is compared.
    const column = "ALTER TABLE events ADD COLUMN b String DEFAULT '\\xFF'";
    expect(yield* changes([events], [events, column])).toMatchObject({
      safe: true,
      statements: [column],
    });
  }).pipe(Effect.provide(NodeServices.layer)),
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
  "schema/ and migrations take over from each other only without such rows",
  () =>
    Effect.gen(function* () {
      const at = (source: "schema" | "migrations", list: readonly string[]) =>
        source === "migrations"
          ? steps(...list)
          : list.map((sql, i) => ({ path: `../schema/${i}.sql`, sql }));
      const both = events.replace("a String", "a String, b String");
      const setting = " SETTINGS non_replicated_deduplication_window = 10";
      const refresh =
        "CREATE MATERIALIZED VIEW r REFRESH EVERY 1 HOUR APPEND TO totals AS SELECT id FROM events";
      const from = {
        schema: "created from your migrations, but Clickbox now uses schema/",
        migrations:
          "created from schema/, but Clickbox now uses your migrations",
      };
      for (const [source, before, after, risk] of [
        ["schema", [events, add], [both]],
        ["migrations", [both], [events, add]],
        ["schema", [events], [events + setting]],
        ["schema", [events, insert], [events], "INSERT in 2026_m1/"],
        // The INSERT may have run here before.
        ["migrations", [events], [events, insert], "INSERT in 2026_m1/"],
        [
          "schema",
          [events, "RENAME TABLE events TO other"],
          [events.replace("events", "other")],
          "RENAME TABLE in 2026_m1/",
        ],
        [
          "schema",
          [events, totals, refresh],
          [events, totals, refresh],
          "view with REFRESH in 2026_m2/",
        ],
        [
          "migrations",
          [events, totals, refresh],
          [events, totals],
          "view with REFRESH in schema/2.sql",
        ],
      ] as const) {
        const other = source === "schema" ? "migrations" : "schema";
        const { server, writes, loads, history } = yield* devServer(
          "/project",
          at(other, before),
          (_, answer) => answer(),
        );
        const start = (
          list: readonly string[],
          mode: "keep" | "resetRisky" = "keep",
        ) =>
          apply(
            server,
            { statements: at(source, list), notes: [], tables: [], source },
            mode,
            () => true,
          ).pipe(connected(server));
        const outcome = yield* start(after);
        if (risk) {
          expect(outcome).toMatchObject({
            is: "risky",
            reasons: [
              expect.stringMatching(
                new RegExp(`${from[source]}.*because of this ${risk}`),
              ),
            ],
          });
          expect(writes).toEqual([]);
          expect(yield* start(after, "resetRisky")).toMatchObject({
            is: "reset",
          });
          expect(writes).toContain("DROP DATABASE");
        } else expect(outcome, risk).toMatchObject({ is: "altered" });
        // From now on this source has built the database.
        expect(history.at(-1)!.statements).toBe(
          JSON.stringify(at(source, after)),
        );
        expect(yield* start(after)).toMatchObject({ is: "unchanged" });
        loads.length = 0;
        if (source === "migrations") {
          yield* start([...after, insert]);
          expect(loads).toHaveLength(1);
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "equal statements of the other source still take over",
  () =>
    Effect.gen(function* () {
      const { server, loads } = yield* devServer(
        "/project",
        [{ path: "../schema/events.sql", sql: events }],
        (_, answer) => answer(),
      );
      const start = (...list: string[]) =>
        apply(
          server,
          {
            statements: steps(...list),
            notes: [],
            tables: [],
            source: "migrations",
          },
          "keep",
          () => true,
        ).pipe(connected(server));
      expect(yield* start(events)).toMatchObject({
        is: "altered",
        statements: [],
      });
      expect(yield* start(events, insert)).toMatchObject({ is: "altered" });
      expect(loads).toEqual([insert]);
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
