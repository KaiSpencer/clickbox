import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem } from "effect";
import { join } from "node:path";
import {
  inPlaceChanges,
  migrationChanges,
} from "../../packages/migrations/src/desired.ts";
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
import { follow, report } from "../../packages/cli/src/dev/loop.ts";
import { seedKey } from "../../packages/cli/src/dev/seeds.ts";
import type { SingleStep } from "../../packages/migrations/src/model.ts";
import { engines } from "../../packages/migrations/src/validate.ts";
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
        // Rows from before the column read its default until a merge stores it.
        ...["UInt32 DEFAULT 2", "REMOVE DEFAULT"].map(
          (to) =>
            [
              "default of an added column: " + to,
              [
                events,
                ...Array.from({ length: 12 }, () => insert),
                "ALTER TABLE events ADD COLUMN x UInt32 DEFAULT 1",
              ],
              ["ALTER TABLE events MODIFY COLUMN x " + to],
            ] as const,
        ),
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

// One statement of every kind, so a new kind must be decided here too. It keeps
// all rows on every engine, on none, or on these.
type Keeps = boolean | string[];
const kinds: Record<SingleStep["kind"], [sql: string, keepsRows: Keeps]> = {
  create: ["CREATE TABLE n (id UInt64) ENGINE = Memory", true],
  view: [view.replace(" v ", " n "), true],
  ordinaryView: ["CREATE OR REPLACE VIEW o AS SELECT 2 AS x", true],
  insert: [insert, true],
  addColumn: [add, ["MergeTree", "ReplacingMergeTree"]],
  addIndex: ["ALTER TABLE events ADD INDEX j id TYPE minmax", true],
  addProjection: [
    "ALTER TABLE events ADD PROJECTION q (SELECT a, count() GROUP BY a)",
    ["MergeTree"],
  ],
  materializeProjection: [
    "ALTER TABLE events MATERIALIZE PROJECTION p",
    ["MergeTree"],
  ],
  clearProjection: ["ALTER TABLE events CLEAR PROJECTION p", ["MergeTree"]],
  dropIndex: ["ALTER TABLE events DROP INDEX i", true],
  dropProjection: ["ALTER TABLE events DROP PROJECTION p", ["MergeTree"]],
  modifyColumn: [
    "ALTER TABLE events MODIFY COLUMN a String DEFAULT 'x'",
    false,
  ],
  modifyCodec: ["ALTER TABLE events MODIFY COLUMN a CODEC(ZSTD)", true],
  commentColumn: ["ALTER TABLE events COMMENT COLUMN a 'x'", true],
  modifyComment: ["ALTER TABLE events MODIFY COMMENT 'x'", true],
  modifyQuery: [
    "ALTER TABLE v MODIFY QUERY SELECT id + 1 AS id FROM events",
    true,
  ],
  modifyRefresh: ["ALTER TABLE r MODIFY REFRESH EVERY 2 HOUR APPEND", true],
  removeTTL: ["ALTER TABLE events REMOVE TTL", false],
  removeColumnTTL: ["ALTER TABLE events MODIFY COLUMN t REMOVE TTL", false],
  modifyTTL: ["ALTER TABLE events MODIFY TTL at + INTERVAL 1 DAY", false],
  modifyColumnTTL: [
    "ALTER TABLE events MODIFY COLUMN t TTL at + INTERVAL 1 DAY",
    false,
  ],
  modifySetting: [
    "ALTER TABLE events MODIFY SETTING max_parts_in_total = 9",
    false,
  ],
  resetSetting: ["ALTER TABLE events RESET SETTING max_parts_in_total", false],
  renameTable: ["RENAME TABLE spare TO n", false],
  renameColumn: ["ALTER TABLE events RENAME COLUMN z TO c", false],
  exchangeTables: ["EXCHANGE TABLES spare AND spare2", false],
  dropTable: ["DROP TABLE spare", false],
  dropColumn: ["ALTER TABLE events DROP COLUMN z", false],
  dropView: ["DROP VIEW v", false],
  storedView: [
    "CREATE MATERIALIZED VIEW n (id UInt64) ENGINE = MergeTree ORDER BY id AS SELECT id FROM events",
    false,
  ],
  dictionary: [
    "CREATE DICTIONARY n (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'spare')) LAYOUT(HASHED()) LIFETIME(300)",
    false,
  ],
  dropDictionary: ["DROP DICTIONARY d", false],
};
// Memory tables cannot have an index, a projection or a TTL.
const mergeTrees = [
  "MergeTree",
  "ReplacingMergeTree(version)",
  "SummingMergeTree",
  "SummingMergeTree(version)",
  "AggregatingMergeTree",
  "CollapsingMergeTree(sign)",
  "VersionedCollapsingMergeTree(sign, version)",
];
it("the next test covers every engine", () => {
  expect(new Set(mergeTrees.map((e) => e.split("(")[0]))).toEqual(
    new Set(engines.filter((e) => e !== "Memory")),
  );
});
it.live.each(mergeTrees)(
  "every kind of new statement is known to keep all rows of a %s table, or needs a reset",
  (engine) =>
    Effect.gen(function* () {
      const before = [
        `CREATE TABLE events (id UInt64, a String, z String, at DateTime, t String TTL at + INTERVAL 9 DAY,
          sign Int8, version UInt8, INDEX i id TYPE minmax, PROJECTION p (SELECT id ORDER BY a))
          ENGINE = ${engine} ORDER BY id TTL at + INTERVAL 9 DAY
          SETTINGS max_parts_in_total = 8, deduplicate_merge_projection_mode = 'rebuild'`,
        totals,
        view,
        totals.replace("totals", "others"),
        "CREATE MATERIALIZED VIEW r REFRESH EVERY 1 HOUR APPEND TO others AS SELECT id FROM events",
        "CREATE VIEW o AS SELECT 1 AS x",
        totals.replace("totals", "spare"),
        totals.replace("totals", "spare2"),
        "CREATE DICTIONARY d (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'others')) LAYOUT(HASHED()) LIFETIME(300)",
      ];
      for (const [kind, [sql, keeps]] of Object.entries(kinds)) {
        const safe =
          typeof keeps === "object"
            ? keeps.includes(engine.split("(")[0]!)
            : keeps;
        expect(yield* changes(before, [...before, sql]), kind).toMatchObject(
          safe
            ? { safe, statements: [sql] }
            : { safe, reasons: [expect.stringContaining(": this ")] },
        );
      }
      const gone = "DROP VIEW o";
      expect(yield* changes(before, [...before, gone])).toMatchObject({
        safe: true,
        statements: [gone],
        views: ["o"],
      });
      // These change nothing, so an older file must not stop them either.
      const again = [
        "ALTER TABLE events ADD PROJECTION IF NOT EXISTS p (SELECT id ORDER BY a)",
        "ALTER TABLE events DROP PROJECTION IF EXISTS missing",
      ];
      expect(yield* changes(before, [...before, ...again])).toMatchObject({
        safe: true,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  60_000,
);

it.live("a new column needs a reset unless merges keep rows whole", () =>
  Effect.gen(function* () {
    const summing = events.replace("MergeTree", "SummingMergeTree");
    const reasons = [
      expect.stringMatching(
        /ADD COLUMN can change what local rows return after a merge: ALTER/,
      ),
    ];
    for (const [name, before, fresh] of [
      ["Summing", [summing], [add]],
      ["with another action", [summing], [add + ", COMMENT COLUMN a 'x'"]],
      [
        "a TTL that combines rows",
        [
          "CREATE TABLE events (id UInt64, a String, at DateTime) ENGINE = MergeTree ORDER BY id TTL at + INTERVAL 1 DAY GROUP BY id",
        ],
        [add],
      ],
      [
        "a TTL that combines rows, added later",
        [
          "CREATE TABLE events (id UInt64, a String, at DateTime) ENGINE = MergeTree ORDER BY id",
          "ALTER TABLE events MODIFY TTL at + INTERVAL 1 DAY GROUP BY id SET a = max(a)",
        ],
        [add],
      ],
      ["Memory", [events.replace(/MergeTree.*/, "Memory")], [add]],
      ["a table from the same statements", [], [summing, add]],
      [
        "renamed before",
        [summing.replace("events", "old"), "RENAME TABLE old TO events"],
        [add],
      ],
      [
        "swapped before",
        [
          events,
          summing.replace("events", "other"),
          "EXCHANGE TABLES events AND other",
        ],
        [add],
      ],
    ] as const)
      expect(
        yield* changes([...before], [...before, ...fresh]),
        name,
      ).toMatchObject({ safe: false, reasons });
    // Also where the column exists. There are no exceptions.
    const maybe = add.replace("COLUMN", "COLUMN IF NOT EXISTS");
    const wide = summing.replace("a String", "a String, b String");
    expect(yield* changes([wide], [wide, maybe])).toMatchObject({
      safe: false,
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "any edit of a statement that ran needs a reset, and names it",
  () =>
    Effect.gen(function* () {
      const both = events.replace("a String", "a String, b String");
      const part = (n: number, sql: string) => ({
        path: `2026_m/migration.sql#0000000${n}`,
        sql,
      });
      for (const [name, before, after, reason] of [
        [
          "edited",
          [events, totals],
          [both, totals],
          "2026_m0/migration.sql was edited after it ran here.",
        ],
        [
          "edited with a new one at the end",
          [events],
          [both, totals],
          "2026_m0/migration.sql was edited after it ran here.",
        ],
        [
          "removed",
          [events, add, totals],
          [events, totals],
          "2026_m1/migration.sql was removed after it ran here.",
        ],
        [
          "last one removed",
          [events, insert],
          [events],
          "2026_m1/migration.sql was removed after it ran here.",
        ],
        [
          "added before",
          [events, totals],
          [events, add, totals],
          "2026_m1/migration.sql is new, but comes before statements that already ran here.",
        ],
        [
          "small letters",
          [events],
          [events.replace("CREATE", "create")],
          "2026_m0/migration.sql was edited after it ran here.",
        ],
      ] as const)
        expect(yield* changes([...before], [...after]), name).toEqual({
          safe: false,
          reasons: [reason],
          advice: expect.stringContaining("undo this edit"),
        });
      expect(
        yield* migrationChanges(
          [part(1, events), part(2, totals)],
          [part(1, events), part(2, totals + " COMMENT 'x'")],
        ),
      ).toMatchObject({
        reasons: [
          "2026_m/migration.sql, statement 2, was edited after it ran here.",
        ],
      });
      expect(
        yield* migrationChanges(
          [{ path: "../external/events.sql", sql: events }],
          [{ path: "../external/events.sql", sql: both }],
        ),
      ).toMatchObject({
        reasons: ["external/events.sql was edited after it ran here."],
      });
      // Comments and spaces are no edit, also in the middle of a statement.
      expect(
        yield* changes(
          [events, insert],
          [
            "-- events\n" +
              events
                .replace(" (", "\n  ( -- the columns\n")
                .replace(", ", " /* and */ , "),
            insert + " ;",
          ],
        ),
      ).toMatchObject({ safe: true, statements: [] });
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
const second = "migrations/20260102000000_more";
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

it.live("the history keeps the source of a dictionary", () =>
  Effect.gen(function* () {
    const create = (name: string) =>
      `CREATE DICTIONARY ${name} (id UInt64) PRIMARY KEY id SOURCE(POSTGRESQL(NAME users TABLE 'users')) LAYOUT(HASHED()) LIFETIME(300)`;
    const { migrations } = yield* project({
      [first]: [events, create("kept"), create("gone")].join(";"),
      [second + "/migration.sql"]:
        "DROP DICTIONARY gone; CREATE VIEW gone AS SELECT 1 AS x",
    });
    const wanted = yield* desired(migrations, "migrations").pipe(
      using(take(migrations, "migrations")),
    );
    expect(wanted).toMatchObject({
      statements: [
        { sql: events + ";" },
        { sql: create("kept") + ";" },
        { sql: create("gone") },
        { sql: "DROP DICTIONARY gone;" },
        { sql: "CREATE VIEW gone AS SELECT 1 AS x" },
      ],
      objects: 3,
      tables: ["events"],
      notes: [],
      remarks: [
        "kept: this dictionary is empty here, because clickbox dev does not connect to its source. Lookups return the default values",
      ],
    });
    // Another source would not show in the local database.
    const [table, kept] = wanted.statements.map((s) => s.sql);
    expect(
      yield* changes(
        [table!, kept!],
        [table!, kept!.replace("'users'", "'x'")],
      ),
    ).toMatchObject({ safe: false });
    expect(yield* changes([table!, kept!], [table!, kept!, add])).toMatchObject(
      {
        safe: true,
        statements: [add],
      },
    );
    expect(yield* changes([table!], [table!, kept!])).toMatchObject({
      reasons: [
        expect.stringContaining(
          "this CREATE DICTIONARY runs only in a new database",
        ),
      ],
    });
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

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
      expect(String(failure)).toContain(
        "uses migrations/. Restart clickbox dev to use schema/",
      );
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
      expect(
        String(
          yield* desired(migrations, "migrations").pipe(
            using(without),
            Effect.flip,
          ),
        ),
      ).toContain("migrations/ is gone, and this session uses it.");
      // Migrations in a directory of that name have nothing beside them.
      yield* fs.rename(migrations, join(root, "schema"));
      expect(sourceOf(join(root, "schema"))).toBe("migrations");
    }).pipe(Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "a switch between schema/ and migrations always needs a reset",
  () =>
    Effect.gen(function* () {
      const at = (source: "schema" | "migrations", list: readonly string[]) =>
        source === "migrations"
          ? steps(...list)
          : list.map((sql, i) => ({ path: `../schema/${i}.sql`, sql }));
      for (const [source, reason, advice] of [
        ["schema", "created from your migrations", "remove schema/ again"],
        ["migrations", "created from schema/", "restore schema/"],
      ] as const) {
        const other = source === "schema" ? "migrations" : "schema";
        const { server, writes, history } = yield* devServer(
          "/project",
          at(other, [events]),
          (_, answer) => answer(),
        );
        const start = (mode: "keep" | "resetRisky") =>
          apply(
            server,
            {
              // Even with the same statements.
              statements: at(source, [events]),
              notes: [],
              tables: [],
              source,
            },
            mode,
            () => true,
          ).pipe(connected(server));
        expect(yield* start("keep")).toMatchObject({
          is: "risky",
          reasons: [expect.stringContaining(reason)],
          advice: expect.stringContaining(advice),
        });
        expect(writes).toEqual([]);
        expect(yield* start("resetRisky")).toMatchObject({ is: "reset" });
        expect(history.at(-1)!.statements).toBe(
          JSON.stringify(at(source, [events])),
        );
        expect(yield* start("keep")).toMatchObject({ is: "unchanged" });
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "an ordinary view is only replaced or dropped if it is still the same",
  () =>
    Effect.gen(function* () {
      const old = "CREATE VIEW o AS SELECT id FROM events";
      const replace = "CREATE OR REPLACE VIEW o AS SELECT a FROM events";
      const drop = "DROP VIEW o";
      const mine = { name: "o", engine: "MergeTree", uuid: "mine" };
      const others = { name: "o", engine: "View", uuid: "others" };
      const made = steps(events, old);
      const begin = Effect.fnUntraced(function* (...fresh: string[]) {
        const found = yield* devServer("/project", made, (_, answer) =>
          answer(),
        );
        found.objects.push({ name: "o", engine: "View", uuid: "ours" });
        const run = apply(
          found.server,
          {
            statements: steps(events, old, ...fresh),
            notes: [],
            tables: [],
            source: "migrations",
          },
          "keep",
          () => true,
        ).pipe(connected(found.server));
        return { ...found, run };
      });
      for (const [fresh, after] of [
        [[replace], ["o"]],
        [[drop], []],
        // Each statement expects what the one before it left.
        [[replace, replace.replace("a FROM", "1 FROM"), drop], []],
        [[drop, old], ["o"]],
      ] as const) {
        const { run, objects, history } = yield* begin(...fresh);
        expect(yield* run, fresh.join()).toMatchObject({ is: "altered" });
        expect(objects.map((o) => o.name)).toEqual(after);
        // The same format as in 0.9.0.
        expect(history.at(-1)!.statements).toBe(
          JSON.stringify(steps(events, old, ...fresh)),
        );
      }
      // Something else of the user has the name, so nothing runs at all.
      for (const sql of [replace, drop])
        for (const engine of ["MergeTree", "MaterializedView", "Dictionary"]) {
          const { run, objects, writes } = yield* begin(sql);
          objects.splice(0, 1, { ...mine, engine });
          expect(yield* run).toMatchObject({
            is: "risky",
            reasons: [expect.stringMatching(/^o: .*not an ordinary view/)],
          });
          expect(writes).toEqual([]);
          expect(objects).toEqual([{ ...mine, engine }]);
        }
      // It takes the name after the plan was made.
      for (const sql of [replace, drop])
        for (const late of [mine, others]) {
          const { run, objects, history, reads } = yield* begin(sql);
          reads.on = () => {
            if (history.length > 1) objects.splice(0, 1, late);
          };
          expect(yield* run).toMatchObject({
            is: "risky",
            reasons: [expect.stringContaining("not the view that was planned")],
          });
          expect(objects).toEqual([late]);
          // The database is as it was, and complete.
          expect(history.at(-1)).toMatchObject({
            phase: "applied",
            statements: JSON.stringify(made),
          });
        }
      // The same with only another kind.
      for (const sql of [replace, drop]) {
        const { run, objects, history, reads } = yield* begin(sql);
        const late = { ...mine, uuid: "ours" };
        reads.on = () => {
          if (history.length > 1) objects.splice(0, 1, late);
        };
        expect(yield* run).toMatchObject({ is: "risky" });
        expect(objects).toEqual([late]);
      }
      // A view of the user belongs to the definitions if it was there before the
      // change was saved. It holds no rows.
      for (const [fresh, after] of [
        [[replace], 1],
        [[drop], 0],
        [[add, drop], 0],
      ] as const) {
        const { run, objects } = yield* begin(...fresh);
        objects.splice(0, 1, others);
        expect(yield* run).toMatchObject({ is: "altered" });
        expect(objects).not.toContain(others);
        expect(objects.length).toBe(after);
      }
      // What was dropped by hand is not dropped again, because somebody can
      // create another view with the name in the meantime.
      for (const fresh of [[drop], [add, drop]]) {
        const { run, objects, history, reads } = yield* begin(...fresh);
        objects.splice(0);
        reads.on = () => {
          if (history.length > 1) objects.splice(0, 1, others);
        };
        expect(yield* run).toMatchObject({
          is: "altered",
          statements: fresh.slice(0, -1),
          notes: ["o: not dropped, because it is already gone."],
        });
        reads.on = undefined;
        if (fresh.length > 1) expect(objects).toEqual([others]);
        expect(history.at(-1)!.phase).toBe("applied");
      }
      // A new index in a table that takes the name later hides nothing.
      const later = yield* begin(
        insert,
        drop,
        totals.replace("totals", "o"),
        "ALTER TABLE o ADD INDEX i id TYPE minmax",
      );
      later.objects.splice(0, 1, mine);
      expect(yield* later.run).toMatchObject({
        is: "risky",
        reasons: [expect.stringMatching(/^o: .*not an ordinary view/)],
      });
      expect(later.writes).toEqual([]);
      // The user's own view has the name of a new one, even of a short-lived one.
      for (const create of [
        "CREATE VIEW n AS SELECT 1 AS x",
        "CREATE VIEW IF NOT EXISTS n AS SELECT 1 AS x",
        "CREATE OR REPLACE VIEW n AS SELECT 1 AS x",
      ])
        for (const fresh of [[create], [create, "DROP VIEW n"]]) {
          const { run, columns, objects, writes } = yield* begin(...fresh);
          objects.push({ ...others, name: "n" });
          // Only its name is listed, as for a view with parameters.
          columns.push({ table: "n", name: "", type: "" });
          expect(yield* run, fresh.join()).toMatchObject({
            is: "risky",
            reasons: [expect.stringMatching(/^n: this already exists here/)],
          });
          expect(writes).toEqual([]);
        }
      // It was renamed away only while the names were compared.
      for (const engine of ["View", "MergeTree"]) {
        const { run, objects } = yield* begin(
          "CREATE OR REPLACE VIEW n AS SELECT 1 AS x",
        );
        const late = { name: "n", engine, uuid: "late" };
        objects.push(late);
        expect(yield* run).toMatchObject({ is: "risky" });
        expect(objects).toContain(late);
      }
      // A table takes the name right after the view was created.
      const swapped = yield* begin(replace, add);
      swapped.reads.on = () => {
        if (swapped.writes.includes("CREATE OR"))
          swapped.objects.splice(0, 1, mine);
      };
      expect(String(yield* Effect.flip(swapped.run))).toContain(
        "o is not an ordinary view after this statement",
      );
      expect(swapped.writes).not.toContain("ALTER TABLE");
      expect(swapped.history.at(-1)!.phase).toBe("creating");
      // Something else has run by then.
      const { run, objects, history, reads } = yield* begin(add, replace);
      reads.on = () => {
        if (history.length > 1) objects.splice(0, 1, mine);
      };
      expect(String(yield* Effect.flip(run))).toContain(
        "not the view that was planned",
      );
      expect(objects).toEqual([mine]);
      expect(history.at(-1)!.phase).toBe("creating");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30_000,
);

it.live(
  "a new table or view is sent without IF NOT EXISTS",
  () =>
    Effect.gen(function* () {
      const table = events.replace(
        "a String",
        "a String, INDEX i id TYPE minmax",
      );
      const old = "CREATE VIEW o AS SELECT id FROM events";
      const maybe = "CREATE TABLE IF NOT EXISTS o (id UInt64) ENGINE = Memory";
      const alter = "ALTER TABLE events ADD ";
      for (const [fresh, sent] of [
        [[maybe], [maybe.replace("IF NOT EXISTS ", "")]],
        [
          [
            "create table /* a */ if not exists /* b */ o (id UInt8) engine=Memory",
          ],
          ["create table /* a */ o (id UInt8) engine=Memory"],
        ],
        // The second one changes nothing, as the definitions say.
        [
          [maybe, maybe],
          [maybe.replace("IF NOT EXISTS ", ""), maybe],
        ],
        [
          [totals, view.replace("VIEW", "VIEW IF NOT EXISTS")],
          [totals, view],
        ],
        [
          ["CREATE VIEW IF NOT EXISTS n AS SELECT 1 AS x"],
          ["CREATE VIEW n AS SELECT 1 AS x"],
        ],
        // These hold no rows, and the definitions can have the name already.
        [
          [
            alter +
              "COLUMN IF NOT EXISTS a String, ADD INDEX IF NOT EXISTS i id TYPE minmax",
          ],
          [
            alter +
              "COLUMN IF NOT EXISTS a String, ADD INDEX IF NOT EXISTS i id TYPE minmax",
          ],
        ],
      ] as const)
        expect(
          yield* changes([table], [table, ...fresh]),
          fresh.join(),
        ).toMatchObject({ safe: true, statements: sent });
      // The name of a dropped view is free. Its columns say nothing about the
      // table, which has this one already.
      const rest = [
        "ALTER TABLE o ADD COLUMN IF NOT EXISTS id UInt64",
        "ALTER TABLE o ADD COLUMN IF NOT EXISTS x UInt64",
      ];
      const kept = maybe.replace("Memory", "MergeTree ORDER BY id");
      expect(
        yield* changes(
          [table, old],
          [table, old, "DROP VIEW o", kept, ...rest],
        ),
      ).toMatchObject({
        statements: [
          "DROP VIEW o",
          kept.replace("IF NOT EXISTS ", ""),
          ...rest,
        ],
      });
      // A refused CREATE changed nothing, because none can also copy rows.
      for (const copies of [
        "CREATE TABLE c ENGINE = Memory AS SELECT id FROM events",
        view.replace(" AS ", " POPULATE AS "),
        view.replace("TO totals", "ENGINE = Memory POPULATE"),
      ])
        expect(
          yield* changes([table, totals], [table, totals, copies]),
          copies,
        ).toMatchObject({ safe: false });
      // The same with schema/, where a new view is sent as written.
      const at = (...list: string[]) =>
        list.map((sql, i) => ({ path: `../schema/${i}.sql`, sql }));
      expect(
        yield* inPlaceChanges(
          at(events, totals),
          at(events, totals, view.replace("VIEW", "VIEW IF NOT EXISTS")),
        ),
      ).toMatchObject({ safe: true, statements: [view] });
    }).pipe(Effect.provide(NodeServices.layer)),
  20_000,
);

it.live("an INSERT that fails is never taken for a refused name", () =>
  Effect.gen(function* () {
    const { server, history, fail } = yield* devServer(
      "/project",
      steps(events),
      (_, answer) => answer(),
    );
    // A view can throw this after the table has stored the rows.
    fail(
      "events",
      "Code: 57. DB::Exception: The customer already exists. (TABLE_ALREADY_EXISTS)",
    );
    const error = yield* apply(
      server,
      {
        statements: steps(events, insert),
        notes: [],
        tables: [],
        source: "migrations",
      },
      "keep",
      () => true,
    ).pipe(connected(server), Effect.flip);
    expect(String(error)).toContain("The database is incomplete.");
    expect(String(error)).not.toContain("A reset deletes it too");
    // So a restart does not send it again.
    expect(history.at(-1)!.phase).toBe("creating");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live(
  "a table that takes a name at any moment of a change is never used",
  () =>
    Effect.gen(function* () {
      const old = "CREATE VIEW o AS SELECT id FROM events";
      const drop = "DROP VIEW o";
      const maybe =
        "CREATE TABLE IF NOT EXISTS o (id UInt64) ENGINE = MergeTree ORDER BY id";
      const refresh =
        "CREATE MATERIALIZED VIEW r REFRESH EVERY 1 HOUR TO o AS SELECT id FROM events";
      for (const [byHand, fresh] of [
        // The user has dropped the view already, so its DROP is not sent.
        [true, [drop, maybe, refresh]],
        [false, [drop, maybe, refresh]],
        [false, [drop, insert, maybe, refresh]],
      ] as const) {
        const seen = new Set<string>();
        for (let moment = 1; ; moment++) {
          const { server, objects, history, reads, writes } = yield* devServer(
            "/project",
            steps(events, old),
            (_, answer) => answer(),
          );
          if (!byHand) objects.push({ name: "o", engine: "View", uuid: "v" });
          const mine = { name: "o", engine: "MergeTree", uuid: "mine" };
          let count = 0;
          reads.on = () => {
            if (++count >= moment && !objects.some((o) => o.name === "o"))
              objects.push(mine);
          };
          const exit = yield* apply(
            server,
            {
              statements: steps(events, old, ...fresh),
              notes: [],
              tables: [],
              source: "migrations",
            },
            "keep",
            () => true,
          ).pipe(connected(server), Effect.exit);
          reads.on = undefined;
          if (!objects.includes(mine)) {
            // It came too late, because our own table has the name.
            expect(exit).toMatchObject({ value: { is: "altered" } });
            expect(history.at(-1)!.statements).toBe(
              JSON.stringify(steps(events, old, ...fresh)),
            );
            break;
          }
          expect(writes).not.toContain("CREATE MATERIALIZED");
          if (exit._tag === "Success") {
            // Nothing has run, and the history says so.
            expect(exit.value).toMatchObject({ is: "risky" });
            expect(history.at(-1)).toMatchObject({
              phase: "applied",
              statements: JSON.stringify(steps(events, old)),
            });
            seen.add("refused");
          } else {
            expect(String(exit.cause)).toContain("A reset deletes it too");
            expect(history.at(-1)!.phase).toBe("creating");
            seen.add("unfinished");
          }
        }
        expect([...seen]).toEqual([byHand ? "refused" : "unfinished"]);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30_000,
);

it.live(
  "an edit is offered once, and the offer ends when the edit is undone",
  () =>
    Effect.gen(function* () {
      const { fs, root, migrations } = yield* project({ [first]: events });
      const applied = [
        { path: "20260101000000_events/migration.sql", sql: events },
      ];
      const { server, writes } = yield* devServer(
        "/project",
        applied,
        (_, answer) => answer(),
      );
      const said: string[] = [];
      const { error } = console;
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          console.error = (line: string) => void said.push(line);
        }),
        () => Effect.sync(() => void (console.error = error)),
      );
      const keys = { reset: false };
      yield* follow({
        server,
        migrations,
        files: take(migrations, "migrations"),
        seeds: seedKey(migrations),
        applied: {
          statements: applied,
          notes: [],
          tables: [],
          source: "migrations",
        },
        damaged: false,
        asked: undefined,
        notes: new Set(),
        resetRisky: false,
        keys: {
          take: () => {
            const was = keys.reset;
            keys.reset = false;
            return was;
          },
          open: () => true,
        },
        usable: Effect.void,
      }).pipe(Effect.forkScoped);
      const save = Effect.fnUntraced(function* (sql: string) {
        yield* fs.writeFileString(join(root, first), sql);
        // Long enough for a round, which waits for two equal copies.
        yield* Effect.sleep("1500 millis");
      });
      const offers = () =>
        said.filter((line) => line.includes("Type r and press Enter")).length;
      yield* save(events.replace("a String", "a String, b String"));
      expect(offers()).toBe(1);
      const text = said.join("\n");
      expect(text).toContain(
        "20260101000000_events/migration.sql was edited after it ran here.",
      );
      expect(text).toContain("loads seed/ again");
      expect(text).toContain("Rows that your application wrote are lost.");
      expect(text).toContain("as a new statement at the end");
      yield* save(events.replace("a String", "a String, b String, c String"));
      expect(offers()).toBe(1);
      expect(writes).toEqual([]);
      yield* save(events);
      expect(said.at(-1)).toContain("The database matches");
      // Without an offer, this only leads to a question.
      keys.reset = true;
      yield* Effect.sleep("500 millis");
      expect(said.at(-1)).toContain("To confirm, type r");
      expect(writes).toEqual([]);
      // The same edit is news again, and an answer to it counts.
      yield* save(events.replace("a String", "a String, b String"));
      expect(offers()).toBe(2);
      yield* save(events.replace("a String", "a String, c String"));
      keys.reset = true;
      yield* Effect.sleep("1500 millis");
      expect(said.join("\n")).toContain("Deleted all local rows");
      expect(writes).toContain("DROP DATABASE");
      // A dictionary that was not created is not called empty.
      const empty = () =>
        said.filter((line) => line.includes("this dictionary is empty here"));
      const before = offers();
      yield* save(
        events.replace("a String", "a String, c String") +
          "; CREATE DICTIONARY extra (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'events')) LAYOUT(HASHED()) LIFETIME(300)",
      );
      expect(offers()).toBe(before + 1);
      expect(said.join("\n")).toContain("this CREATE DICTIONARY runs only");
      expect(empty()).toEqual([]);
      keys.reset = true;
      yield* Effect.sleep("1500 millis");
      expect(empty()).toHaveLength(1);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  30_000,
);

/** The same in a project with schema/. */
const fromSchema = Effect.fn(function* (
  before: string,
  after: string,
  columns: readonly { table: string; name: string; type: string }[],
) {
  const at = (sql: string) => [{ path: "../schema/events.sql", sql }];
  const other = yield* devServer("/project", at(before), (_, answer) =>
    answer(),
  );
  other.columns.push(...columns);
  const outcome = yield* apply(
    other.server,
    { statements: at(after), notes: [], tables: [], source: "schema" },
    "keep",
    () => true,
  ).pipe(connected(other.server));
  expect(other.writes).toEqual([]);
  return outcome;
});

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
      const start = (...after: string[]) =>
        apply(
          server,
          {
            statements: steps(...after),
            notes: [],
            tables: [],
            source: "migrations",
          },
          "keep",
          () => true,
        ).pipe(connected(server));
      const column = "ALTER TABLE events ADD COLUMN IF NOT EXISTS x UInt8";
      expect(yield* start(events, column, mine)).toMatchObject({
        is: "risky",
        reasons: [
          expect.stringMatching(/^mine: this already exists here/),
          expect.stringMatching(/^events\.x: this already exists here/),
        ],
      });
      expect(
        yield* fromSchema(
          events,
          events.replace("a String", "a String, x UInt8"),
          columns,
        ),
      ).toMatchObject({
        is: "risky",
        reasons: [
          expect.stringMatching(/^events\.x: this already exists here/),
        ],
      });
      expect(writes).toEqual([]);
      columns.splice(1);
      expect(yield* start(events, column, mine)).toMatchObject({
        is: "altered",
      });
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
  "a new column looks at the engine that the table has by now",
  () =>
    Effect.gen(function* () {
      const wide = events.replace("a String", "a String, x UInt8");
      const summing = {
        engine: "SummingMergeTree",
        sql: events.replace("MergeTree", "SummingMergeTree"),
      };
      const grouping = {
        engine: "MergeTree",
        sql: "CREATE TABLE dev.events (`id` UInt64, `at` DateTime) ENGINE = MergeTree ORDER BY id TTL at + toIntervalDay(1) GROUP BY id SETTINGS index_granularity = 8192",
      };
      for (const [source, after] of [
        ["schema", [wide]],
        ["migrations", [events, "ALTER TABLE events ADD COLUMN x UInt8"]],
      ] as const)
        for (const [now, reason] of [
          [
            summing,
            /^events: this has the engine SummingMergeTree here, .* made it MergeTree/,
          ],
          [grouping, /^events: this has a TTL with GROUP BY here/],
          [undefined, undefined],
        ] as const) {
          const named = (list: readonly string[]) =>
            source === "schema"
              ? list.map((sql) => ({ path: "../schema/events.sql", sql }))
              : steps(...list);
          const { server, writes, live } = yield* devServer(
            "/project",
            named([events]),
            (_, answer) => answer(),
          );
          Object.assign(live, now);
          const outcome = yield* apply(
            server,
            { statements: named(after), notes: [], tables: [], source },
            "keep",
            () => true,
          ).pipe(connected(server));
          expect(outcome, source).toMatchObject(
            reason
              ? { is: "risky", reasons: [expect.stringMatching(reason)] }
              : { is: "altered" },
          );
          if (reason) expect(writes).toEqual([]);
        }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "a new default never changes a type that the user gave a column",
  () =>
    Effect.gen(function* () {
      const table = events.replace("a String", "a UInt8");
      const edited = table.replace("a UInt8", "a UInt8 DEFAULT 2");
      expect(
        yield* fromSchema(table, edited, [
          { table: "events", name: "a", type: "UInt16" },
        ]),
      ).toMatchObject({
        is: "risky",
        reasons: [
          expect.stringMatching(
            /^events\.a: this has the type UInt16 here, .* made it UInt8/,
          ),
        ],
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "an index or a projection that the user made is not taken for a new one",
  () =>
    Effect.gen(function* () {
      const index = "INDEX i id TYPE minmax";
      const projection = "PROJECTION i (SELECT id ORDER BY a)";
      for (const [part, definition] of [
        ["index", index],
        ["projection", projection],
      ] as const) {
        const add = `ALTER TABLE events ADD ${definition}`;
        const saved = events.replace("a String", "a String, " + definition);
        const again = add.replace(" i ", " IF NOT EXISTS i ");
        for (const [before, fresh, there, is] of [
          [events, add, part, "risky"],
          [events, again, part, "risky"],
          [events, add, "neither", "altered"],
          // An index and a projection can share a name.
          [events, add, part === "index" ? "projection" : "index", "altered"],
          // The definitions made this one.
          [saved, again, part, "altered"],
          [saved, `ALTER TABLE events DROP ${part} i; ${add}`, part, "altered"],
        ] as const) {
          const { server, parts } = yield* devServer(
            "/project",
            steps(before),
            (_, answer) => answer(),
          );
          parts.push({ part: there, table: "events", name: "i", type: "" });
          const outcome = yield* apply(
            server,
            {
              statements: steps(before, ...fresh.split("; ")),
              notes: [],
              tables: [],
              source: "migrations",
            },
            "keep",
            () => true,
          ).pipe(connected(server));
          expect(outcome, `${there}: ${fresh}`).toMatchObject({
            is,
            ...(is === "risky" && {
              reasons: [
                expect.stringContaining(
                  `${part} events.i: this already exists`,
                ),
              ],
            }),
          });
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30_000,
);

it.live("messages name the file, also for a rebuild written in steps", () =>
  Effect.gen(function* () {
    const p = "ALTER TABLE events ADD PROJECTION p (SELECT id ORDER BY a)";
    const build = "ALTER TABLE events MATERIALIZE PROJECTION p";
    const clear = "ALTER TABLE events CLEAR PROJECTION p";
    const cleared = yield* changes(
      [events, p, build],
      [events, p, build, clear],
    );
    expect(cleared).toMatchObject({
      safe: true,
      notes: [
        expect.stringContaining(
          "MATERIALIZE PROJECTION in 2026_m2/migration.sql built",
        ),
      ],
    });
    const rebuild = [
      events.replace("events", "events_new").replace("BY id", "BY (a, id)"),
      "INSERT INTO events_new (id, a) SELECT id, a FROM events",
      "EXCHANGE TABLES events AND events_new",
      "RENAME TABLE events_new TO events_old",
    ].map((sql, i) => ({ path: `2027_r/migration.sql#0000000${i + 1}`, sql }));
    const [before] = steps(events);
    expect(
      yield* migrationChanges([before!, rebuild[0]!], [before!, ...rebuild]),
    ).toEqual({
      safe: false,
      reasons: [
        expect.stringMatching(
          /^2027_r\/migration\.sql: this rebuild already created events_new here/,
        ),
      ],
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);
