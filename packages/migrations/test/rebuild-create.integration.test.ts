import { expect, it } from "@effect/vitest";
import { platform } from "@clickbox/core/platform";
import { Effect, FileSystem } from "effect";
import { join } from "node:path";
import { checkDesired, generate } from "../src/generate.ts";
import { createRebuild } from "../src/rebuild-create.ts";
import { createMigration, initialize, load } from "../src/source.ts";

const EVENTS = `CREATE TABLE events (
  id UInt32,
  tenant UInt32 DEFAULT 7,
  day Date,
  name String DEFAULT upper('x') COMMENT 'It''s a name' CODEC(ZSTD(3)),
  \`from\` LowCardinality(String),
  made DateTime MATERIALIZED now(),
  twice UInt64 ALIAS id * 2,
  INDEX by_name name TYPE bloom_filter(0.01) GRANULARITY 4,
  CONSTRAINT positive CHECK tenant >= 0
) ENGINE = MergeTree PARTITION BY toYYYYMM(day) ORDER BY id
SETTINGS index_granularity = 1024, ttl_only_drop_parts = 1
COMMENT 'All events'`;
const change = (...edits: [string, string][]) =>
  edits.reduce((sql, [from, to]) => {
    if (!sql.includes(from)) throw Error("Missing " + from);
    return sql.replace(from, to);
  }, EVENTS);
const byTenant: [string, string] = ["ORDER BY id", "ORDER BY (tenant, id)"];

const project = Effect.fn("Test.project")(function* (
  history: string,
  desired: Record<string, string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const root = join(dir, "migrations");
  yield* initialize(root);
  yield* createMigration(root, "initial", history + ";\n");
  yield* fs.makeDirectory(join(dir, "schema"));
  const save = (files: Record<string, string>) =>
    Effect.forEach(Object.entries(files), ([name, sql]) =>
      fs.writeFileString(join(dir, "schema", name + ".sql"), sql + ";\n"),
    );
  yield* save(desired);
  const create = (table = "events") =>
    Effect.gen(function* () {
      const plan = yield* createRebuild(root, table);
      return { ...plan, path: yield* plan.write };
    });
  // What `migrate generate` would still change.
  const rest = (options = {}) =>
    generate(root, "rest", { preview: true, ...options }).pipe(
      Effect.map((r) => r.sql),
    );
  return { root, save, create, rest, fs };
});
const live = (
  name: string,
  test: () => Effect.Effect<void, unknown, any>,
  timeout?: number,
) =>
  it.live(
    name,
    () => test().pipe(Effect.scoped, Effect.provide(platform)) as never,
    timeout,
  );

const names =
  "CREATE TABLE names (id UInt64, name String) ENGINE = MergeTree ORDER BY id";
const dictionary = (name: string, source: string) =>
  `CREATE DICTIONARY ${name} (id UInt64, name String) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE '${source}')) LAYOUT(HASHED()) LIFETIME(300)`;
live("keeps an old table apart from schema/, next to a dictionary", () =>
  Effect.gen(function* () {
    const p = yield* project(
      [EVENTS, names, dictionary("d", "names")].join(";\n"),
      { events: change(byTenant), names, d: dictionary("d", "names") },
    );
    const { notes, old } = yield* p.create();
    expect(notes).toEqual([]);
    expect(yield* checkDesired(p.root, yield* load(p.root))).toBe(true);
    expect(yield* p.rest()).toEqual([]);
    expect(yield* p.rest({ dropTable: [old], destructive: true })).toEqual([
      `DROP TABLE ${old};`,
    ]);
  }),
);
live("keeps an old table whose default uses a dictionary", () =>
  Effect.gen(function* () {
    const using = (sql: string) =>
      sql.replace("upper('x')", "dictGet('d', 'name', toUInt64(id))");
    const d = dictionary("d", "names");
    const p = yield* project([names, d, using(EVENTS)].join(";\n"), {
      events: using(change(byTenant)),
      names,
      d,
    });
    yield* p.create();
    expect(yield* checkDesired(p.root, yield* load(p.root))).toBe(true);
    expect(yield* p.rest()).toEqual([]);
  }),
);
live("refuses a table that a dictionary reads, until it is dropped", () =>
  Effect.gen(function* () {
    const d = dictionary("d", "events");
    const p = yield* project([EVENTS, d].join(";\n"), {
      events: change(byTenant),
      d,
    });
    const error = yield* Effect.flip(p.create());
    expect(String(error)).toMatch(
      /Dictionary d reads this table\. Drop it in a migration before the rebuild/,
    );
    yield* createMigration(p.root, "drop", "DROP DICTIONARY d;\n");
    const { old, notes } = yield* p.create();
    // The dictionary stays in schema/, so generate creates it again.
    expect(notes).toContain(
      "schema/ has other changes that are not in this migration: d. Run clickbox migrate generate for them.",
    );
    yield* generate(p.root, "again", {});
    expect(yield* checkDesired(p.root, yield* load(p.root))).toBe(true);
    expect(yield* p.rest()).toEqual([]);
    expect(old).toMatch(/^events_old_/);
  }),
);
live("leaves a changed dictionary to migrate generate", () =>
  Effect.gen(function* () {
    const d = dictionary("d", "names");
    const p = yield* project([EVENTS, names, d].join(";\n"), {
      events: change(byTenant),
      names,
      d: d.replace("300", "400"),
    });
    expect((yield* p.create()).notes).toEqual([
      "schema/ has other changes that are not in this migration: d. Run clickbox migrate generate for them.",
    ]);
    expect(yield* p.rest()).toEqual([
      expect.stringMatching(/^CREATE OR REPLACE DICTIONARY d .*LIFETIME/s),
    ]);
  }),
);
live("goes by what a dictionary reads now, not by an earlier one", () =>
  Effect.gen(function* () {
    const p = yield* project(
      [
        EVENTS,
        names,
        dictionary("d", "events"),
        "DROP DICTIONARY d",
        dictionary("d", "names"),
      ].join(";\n"),
      { events: change(byTenant), names, d: dictionary("d", "names") },
    );
    expect((yield* p.create()).old).toMatch(/^events_old_/);
  }),
);
live("does not reuse the name of a dictionary that is gone", () =>
  Effect.gen(function* () {
    const p = yield* project(
      [
        EVENTS,
        names,
        dictionary("events_new", "names"),
        "DROP DICTIONARY events_new",
      ].join(";\n"),
      { events: change(byTenant), names },
    );
    const { sql } = yield* p.create();
    expect(sql[0]).toMatch(/^CREATE TABLE events_new_\d{14} /);
  }),
);

live("keeps everything that the new layout does not change", () =>
  Effect.gen(function* () {
    const p = yield* project(EVENTS, {
      events: change(
        byTenant,
        ["PARTITION BY toYYYYMM(day)", "PARTITION BY day"],
        ["id UInt32", "id UInt64"],
      ),
    });
    const { sql, old, notes } = yield* p.create();
    expect(notes).toEqual([]);
    expect(old).toMatch(/^events_old_\d{14}$/);
    const [create, copy, swap, rename] = sql;
    expect(create).toMatch(/^CREATE TABLE events_new \(/);
    for (const part of [
      "`id` UInt64",
      "DEFAULT 7",
      "DEFAULT upper('x')",
      "COMMENT 'It\\'s a name'",
      "CODEC(ZSTD(3))",
      "MATERIALIZED now()",
      "ALIAS id * 2",
      "INDEX by_name name TYPE bloom_filter(0.01) GRANULARITY 4",
      "CONSTRAINT positive CHECK tenant >= 0",
      "PARTITION BY day ORDER BY (tenant, id)",
      "index_granularity = 1024",
      "ttl_only_drop_parts = 1",
      "COMMENT 'All events'",
    ])
      expect(create).toContain(part);
    const columns = "id, tenant, day, name, `from`, made";
    expect(copy).toBe(
      `INSERT INTO events_new (${columns}) SETTINGS insert_allow_materialized_columns = 1 SELECT ${columns} FROM events;`,
    );
    expect(swap).toBe("EXCHANGE TABLES events AND events_new;");
    expect(rename).toBe(`RENAME TABLE events_new TO ${old};`);
    expect(yield* p.rest()).toEqual([]);
    expect(yield* checkDesired(p.root, yield* load(p.root))).toBe(true);
    // A missing file never drops it, and naming it does.
    expect(yield* p.rest({ dropTable: [old], destructive: true })).toEqual([
      `DROP TABLE ${old};`,
    ]);
    // The new table of an earlier rebuild can have its name again.
    yield* p.save({ events: change(["id UInt32", "id UInt64"]) });
    const second = yield* p.create();
    expect(second.sql[0]).toMatch(/^CREATE TABLE events_new \(/);
    expect(second.old).not.toBe(old);
    expect(yield* p.rest()).toEqual([]);
  }),
);

live("keeps bytes that are not UTF-8", () =>
  Effect.gen(function* () {
    const layout = (type: string, key: string) =>
      `CREATE TABLE events (id UInt32, v ${type}, e Enum8('\\xFF' = 1, '\\xFE' = 2), s String DEFAULT '\\xFF\uFFFD' COMMENT '\\xFE', PROJECTION \`p\\xFE\` (SELECT id, s ORDER BY s)) ENGINE = MergeTree PARTITION BY s = '\\xFF' ORDER BY ${key}`;
    const p = yield* project(layout("UInt32", "id"), {
      events: layout("UInt64", "(v, s, id)"),
    });
    const { sql } = yield* p.create();
    for (const part of [
      "`v` UInt64",
      "'\\xFF' = 1, '\\xFE' = 2",
      "DEFAULT '\\xFF\uFFFD' COMMENT '\\xFE'",
      "PROJECTION `p\\xFE`",
    ])
      expect(sql[0]).toContain(part);
    expect(sql[1]).toContain("(id, v, e, s)");
    expect(yield* p.rest()).toEqual([]);
    expect(yield* checkDesired(p.root, yield* load(p.root))).toBe(true);
  }),
);

live("does not reuse the name of another table", () =>
  Effect.gen(function* () {
    const p = yield* project(
      EVENTS +
        ";\nCREATE TABLE events_new (id UInt32) ENGINE=MergeTree ORDER BY id;\nDROP TABLE events_new",
      { events: change(byTenant) },
    );
    expect((yield* p.create()).sql[0]).toMatch(
      /^CREATE TABLE events_new_\d{14} \(/,
    );
    // Loads only if no other table had the name.
    yield* load(p.root);
  }),
);

live("treats a kept table that somebody renamed like any other", () =>
  Effect.gen(function* () {
    const p = yield* project(EVENTS, { events: change(byTenant) });
    const { old } = yield* p.create();
    yield* createMigration(p.root, "move", `RENAME TABLE ${old} TO archive;\n`);
    const error = yield* Effect.flip(p.rest());
    expect(String(error)).toContain(
      "archive: Refusing automatic table deletion",
    );
    // Nor is another table kept because it has the name now.
    yield* p.save({
      archive: change(["TABLE events", "TABLE archive"]),
    });
    yield* createMigration(
      p.root,
      "again",
      `CREATE TABLE ${old} (id UInt32) ENGINE=MergeTree ORDER BY id;\n`,
    );
    expect(String(yield* Effect.flip(p.rest()))).toContain(
      old + ": Refusing automatic table deletion",
    );
  }),
);

live("writes nothing if the sources changed since they were compared", () =>
  Effect.gen(function* () {
    const p = yield* project(EVENTS, { events: change(byTenant) });
    const stale = (edit: Effect.Effect<unknown, unknown, any>) =>
      Effect.gen(function* () {
        const { write } = yield* createRebuild(p.root, "events");
        yield* edit;
        const before = yield* p.fs.readDirectory(p.root);
        expect(String(yield* Effect.flip(write))).toMatch(/changed while/);
        expect(yield* p.fs.readDirectory(p.root)).toEqual(before);
      });
    const external = join(p.root, "..", "external");
    yield* p.fs.makeDirectory(external);
    yield* stale(
      p.fs.writeFileString(
        join(external, "other.sql"),
        "CREATE TABLE other (id UInt8) ENGINE=Memory;\n",
      ),
    );
    yield* stale(
      p.save({
        events: change(byTenant, [
          "PARTITION BY toYYYYMM(day)",
          "PARTITION BY day",
        ]),
      }),
    );
    yield* stale(
      createMigration(
        p.root,
        "comment",
        "ALTER TABLE events COMMENT COLUMN day 'The day';\n",
      ),
    );
  }),
);

live("notices an edit that comes while it reads the sources", () =>
  Effect.gen(function* () {
    const p = yield* project(EVENTS, { events: change(byTenant) });
    const [initial] = (yield* p.fs.readDirectory(p.root)).filter((f) =>
      f.endsWith("_initial"),
    );
    const file = join(p.root, initial!, "migration.sql");
    let edited = false;
    const fs = {
      ...p.fs,
      // The first reader still gets the old text.
      readFileString: (path: string, encoding?: string) =>
        p.fs.readFileString(path, encoding).pipe(
          Effect.tap((text) => {
            if (path !== file || edited) return Effect.void;
            edited = true;
            return p.fs.writeFileString(
              file,
              text.replace("tenant UInt32", "tenant UInt32 COMMENT 'x'"),
            );
          }),
        ),
    };
    const failed = Effect.gen(function* () {
      const { write } = yield* createRebuild(p.root, "events");
      return yield* write;
    }).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.flip);
    expect(String(yield* failed)).toMatch(/changed while/);
    expect(edited).toBe(true);
  }),
);

live("names the views that write and the other changes", () =>
  Effect.gen(function* () {
    const others = {
      raw: "CREATE TABLE raw (id UInt32, day Date) ENGINE=MergeTree ORDER BY id",
      fill: "CREATE MATERIALIZED VIEW fill TO events AS SELECT id, day FROM raw",
      hourly:
        "CREATE MATERIALIZED VIEW hourly REFRESH EVERY 1 HOUR APPEND TO events AS SELECT id, day FROM raw",
      ids: "CREATE VIEW ids AS SELECT id FROM events",
    };
    const p = yield* project([EVENTS, ...Object.values(others)].join(";\n"), {
      ...others,
      events: change(byTenant, [
        "ttl_only_drop_parts = 1",
        "ttl_only_drop_parts = 0",
      ]),
      more: "CREATE TABLE more (id UInt32) ENGINE=MergeTree ORDER BY id",
    });
    const { notes } = yield* p.create();
    expect(notes).toEqual([
      expect.stringContaining("other settings: ttl_only_drop_parts"),
      expect.stringContaining("pause writes to raw too"),
      expect.stringContaining("SYSTEM STOP VIEW hourly"),
      expect.stringContaining("not in this migration: more"),
    ]);
    expect(yield* p.rest()).toEqual([
      expect.stringContaining("CREATE TABLE more"),
    ]);
  }),
);

const table = (columns: string, tail: string, engine = "MergeTree") =>
  `CREATE TABLE events (${columns}) ENGINE=${engine} ${tail}`;
const refusals: Record<string, [string, string, RegExp]> = {
  "no difference": [EVENTS, EVENTS, /agree on this table/],
  "a change that needs no rebuild": [
    EVENTS,
    change(["ttl_only_drop_parts = 1", "ttl_only_drop_parts = 0"]),
    /needs no rebuild/,
  ],
  "a wider column outside the keys": [
    EVENTS,
    change(["tenant UInt32", "tenant UInt64"]),
    /needs no rebuild/,
  ],
  "an index, a codec and a new column": [
    EVENTS,
    change(
      byTenant,
      ["GRANULARITY 4", "GRANULARITY 2"],
      ["ZSTD(3)", "ZSTD(4)"],
      ["day Date,", "day Date, more String,"],
    ),
    /also changes column name, INDEX by_name, column more\./,
  ],
  "a constraint": [
    EVENTS,
    change(byTenant, ["tenant >= 0", "id >= 1"]),
    /also changes CONSTRAINT positive\./,
  ],
  "the comment of the table": [
    EVENTS,
    change(byTenant, ["All events", "Some events"]),
    /also changes the table comment\./,
  ],
  "a default beside a wider type": [
    EVENTS,
    change(byTenant, ["tenant UInt32 DEFAULT 7", "tenant UInt64 DEFAULT 8"]),
    /also changes column tenant\./,
  ],
  "another order of columns": [
    table("id UInt32, a String, b String", "ORDER BY id"),
    table("id UInt32, b String, a String", "ORDER BY (a, id)"),
    /also changes the order of the columns\./,
  ],
  "a TTL that changes": [
    table("id UInt32, day Date", "ORDER BY id"),
    table("id UInt32, day Date", "ORDER BY (day, id) TTL day + INTERVAL 1 DAY"),
    /also changes TTL\./,
  ],
  "a table with a TTL": [
    table("id UInt32, day Date", "ORDER BY id TTL day + INTERVAL 1 DAY"),
    table("id UInt32, day Date", "ORDER BY (day, id) TTL day + INTERVAL 1 DAY"),
    /events: A rebuild does not support a TTL/,
  ],
  "a Nested column": [
    table("id UInt32, n Nested(a UInt8)", "ORDER BY id"),
    table("id UInt32, n Nested(a UInt8)", "ORDER BY (id, n.a)"),
    /events: A rebuild does not support Nested/,
  ],
  "a type without a comparison": [
    table("id UInt32, a UInt8, j JSON", "ORDER BY id"),
    table("id UInt32, a UInt8, j JSON", "ORDER BY (a, id)"),
    /Column j has type JSON/,
  ],
  "a larger type that a constraint can see": [
    table("id UInt8, CONSTRAINT small CHECK bitNot(id) < 256", "ORDER BY id"),
    table("id UInt16, CONSTRAINT small CHECK bitNot(id) < 256", "ORDER BY id"),
    /CONSTRAINT small uses id, so a rebuild cannot change its type/,
  ],
  "another byte that is not UTF-8": [
    table("id UInt32, a String DEFAULT '\\xFF'", "ORDER BY id"),
    table("id UInt32, a String DEFAULT '\\xFE'", "ORDER BY (id, a)"),
    /also changes column a\./,
  ],
  "a column name that no text can show": [
    table("id UInt32, `v\\xFF` UInt8", "ORDER BY id"),
    table("id UInt32, `v\\xFF` UInt8", "ORDER BY (id, `v\\xFF`)"),
    /v\\xFF: Unsupported column identifier/,
  ],
  // The elements of the arrays must not count as declarations.
  "a codec before arrays with equal elements": [
    table(
      "id UInt32, a Array(UInt8) DEFAULT [1, 2] CODEC(ZSTD(3)), b Array(UInt8) DEFAULT [1, 2]",
      "ORDER BY id",
    ),
    table(
      "id UInt32, a Array(UInt8) DEFAULT [1, 2], b Array(UInt8) DEFAULT [1, 2]",
      "ORDER BY (id, b)",
    ),
    /also changes column a\./,
  ],
  "another number of equal elements": [
    table("id UInt32, a Array(UInt8) DEFAULT [1, 2, 2]", "ORDER BY id"),
    table("id UInt32, a Array(UInt8) DEFAULT [1, 2]", "ORDER BY (id, a)"),
    /also changes column a\./,
  ],
  "another engine": [
    table("id UInt32, a UInt8", "ORDER BY id"),
    table("id UInt32, a UInt8", "ORDER BY id", "ReplacingMergeTree"),
    /changes from MergeTree to ReplacingMergeTree/,
  ],
  "an engine that merges rows": [
    table("id UInt32, a UInt8", "ORDER BY id", "ReplacingMergeTree"),
    table("id UInt32, a UInt8", "ORDER BY (a, id)", "ReplacingMergeTree"),
    /uses ReplacingMergeTree/,
  ],
  "a wider column of the old partition key": [
    table("id UInt32, a UInt8", "PARTITION BY a ORDER BY id"),
    table("id UInt32, a UInt16", "PARTITION BY a ORDER BY (a, id)"),
    /a is in the partition key of the old table/,
  ],
};
live(
  "refuses before anything is written",
  () =>
    Effect.gen(function* () {
      for (const [name, [before, after, reason]] of Object.entries(refusals)) {
        const p = yield* project(before, { events: after });
        const error = yield* Effect.flip(p.create());
        expect(String((error as Error).message), name).toMatch(reason);
        expect(yield* p.fs.readDirectory(p.root), name).toHaveLength(2);
      }
    }),
  60_000,
);

live("refuses a new type under a view, and objects that are no table", () =>
  Effect.gen(function* () {
    const view = "CREATE VIEW ids AS SELECT id FROM events";
    const p = yield* project(EVENTS + ";\n" + view, {
      events: change(byTenant, ["id UInt32", "id UInt64"]),
      ids: view,
    });
    const refused = (table: string) =>
      Effect.map(Effect.flip(p.create(table)), (e) => (e as Error).message);
    expect(yield* refused("events")).toMatch(/^events: View ids uses .*Drop/);
    expect(yield* refused("ids")).toMatch(/This is a view/);
    expect(yield* refused("settings")).toMatch(/This name is a keyword/);
    expect(yield* refused("nothing")).toMatch(/No migration creates/);
  }),
);

live("generate names the command only where it helps", () =>
  Effect.gen(function* () {
    const reason = (before: string, after: string) =>
      Effect.gen(function* () {
        const p = yield* project(before, { events: after });
        return ((yield* Effect.flip(p.rest())) as Error).message;
      });
    const create = "Run clickbox rebuild create events";
    expect(yield* reason(EVENTS, change(byTenant))).toContain(create);
    expect(yield* reason(EVENTS, change(["id UInt32", "id UInt64"]))).toContain(
      create,
    );
    expect(
      yield* reason(
        EVENTS,
        change(["index_granularity = 1024", "index_granularity = 2048"]),
      ),
    ).toContain(create);
    for (const name of ["another engine", "an engine that merges rows"]) {
      const text = yield* reason(refusals[name]![0], refusals[name]![1]);
      expect(text).toContain("rebuild_required");
      expect(text).not.toContain(create);
    }
  }),
);
