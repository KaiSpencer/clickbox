import { expect, it } from "@effect/vitest";
import { Effect, FileSystem } from "effect";
import { platform } from "@clickbox/core/platform";
import { classifyMigration } from "@clickbox/core/lexer";
import { parseSql } from "@clickbox/core/parser";
import { dirname, join } from "node:path";
import { generate } from "../src/generate.ts";
import { validateBounds } from "../src/backfill.ts";
import {
  definitions,
  openReplay,
  reconstruct,
  reconstructChecked,
} from "../src/schema.ts";
import { createMigration, load } from "../src/source.ts";

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const root = join(dir, "migrations");
  const schema = join(dir, "schema");
  yield* fs.makeDirectory(join(schema, "tables"), { recursive: true });
  const file = join(schema, "tables", "events.sql");
  const sql =
    "CREATE TABLE events (id UInt32, country String) ENGINE=MergeTree ORDER BY id;";
  yield* fs.writeFileString(file, sql);
  return { dir, root, fs, schema, file, sql };
});
it.live(
  "reconstructs equivalent states from cold, warm, moved and corrupted cache inputs",
  () =>
    Effect.gen(function* () {
      const { dir, root, fs, schema, file, sql } = yield* fixture;
      const generated = yield* generate(root, "init", {});
      expect(generated.sql).toHaveLength(1);
      const history = yield* load(root);
      const cold = yield* reconstruct(history);
      expect(yield* reconstruct(history, root)).toEqual(cold);
      expect(yield* reconstruct(history, root)).toEqual(cold);
      const cache = join(dir, ".clickbox", "cache");
      for (const f of yield* fs.readDirectory(cache))
        yield* fs.writeFileString(join(cache, f), "{");
      expect(yield* reconstruct(history, root)).toEqual(cold);
      yield* fs.rename(file, join(schema, "moved.sql"));
      expect((yield* generate(root, "noop", {})).path).toBeNull();
      yield* fs.writeFileString(
        join(schema, "moved.sql"),
        sql.replace("country String", "country String, label String"),
      );
      expect((yield* generate(root, "new", { preview: true })).sql).toEqual([
        "ALTER TABLE events ADD COLUMN label String;",
      ]);
      expect(yield* load(root)).toEqual(history);
    }).pipe(Effect.provide(platform)),
);
it.live.each([
  ["id UInt32, country UInt32", "Type changes"],
  ["country String, id UInt32", "Cannot reproduce"],
  ["id UInt32", "stored values"],
  ["id UInt32, title String", "Possible rename"],
])("refuses unsafe or ambiguous generation for %s", ([columns, reason]) =>
  Effect.gen(function* () {
    const { root, fs, file, sql } = yield* fixture;
    yield* generate(root, "initial", {});
    yield* fs.writeFileString(
      file,
      sql.replace("id UInt32, country String", columns!),
    );
    const error = yield* Effect.flip(generate(root, "change", {}));
    expect(String(error)).toContain(reason);
    expect(yield* load(root)).toHaveLength(1);
  }).pipe(Effect.provide(platform)),
);
// ClickHouse prints such a byte as it is, and text cannot hold it.
it.live("generates and compares bytes that are not UTF-8", () =>
  Effect.gen(function* () {
    const { root, fs, file } = yield* fixture;
    const definitions = (byte: string, change: Record<string, string> = {}) => {
      const at = (place: string) => "\\x" + (change[place] ?? byte);
      return `CREATE TABLE events (id UInt32, d DateTime, c String DEFAULT '${at("default")}' COMMENT '${at("comment")}', e Enum8('${at("enum")}' = 1), x String TTL d + toIntervalDay(length('${at("ttl")}')), INDEX i (c = '${at("index")}') TYPE minmax GRANULARITY 1, PROJECTION p (SELECT id WHERE c = '${at("projection")}' ORDER BY id)) ENGINE = MergeTree ORDER BY id SETTINGS merge_workload = '${at("setting")}' COMMENT '${at("table")}';
CREATE TABLE raw (id UInt32, c String) ENGINE = MergeTree ORDER BY id;
CREATE TABLE totals (id UInt32) ENGINE = MergeTree ORDER BY id;
CREATE MATERIALIZED VIEW v TO totals AS SELECT id FROM raw WHERE c = '${at("view")}';`;
    };
    yield* fs.writeFileString(file, definitions("FF"));
    const { sql } = yield* generate(root, "first", {});
    expect(sql.join().match(/\\xFF/g)).toHaveLength(9);
    expect(sql.join()).not.toContain("\uFFFD");
    expect((yield* generate(root, "same", {})).sql).toEqual([]);
    const save = (change: Record<string, string>) =>
      fs.writeFileString(file, definitions("FF", change));
    for (const [place, statement] of [
      ["default", "MODIFY COLUMN c String DEFAULT '\\xFE'"],
      ["comment", "COMMENT COLUMN c '\\xFE'"],
      ["ttl", "MODIFY COLUMN x TTL d + toIntervalDay(length('\\xFE'))"],
      ["index", "ADD INDEX i (c = '\\xFE')"],
      ["setting", "MODIFY SETTING merge_workload = '\\xFE'"],
      ["table", "MODIFY COMMENT '\\xFE'"],
      ["view", "WHERE c = '\\xFE'"],
      ["projection", "ADD PROJECTION p (SELECT id WHERE c = '\\xFE'"],
    ] as const) {
      yield* save({ [place]: "FE" });
      const changed = yield* generate(root, "next", {
        preview: true,
        preserve: true,
      });
      expect(changed.sql.join("\n"), place).toContain(statement);
    }
    // These cannot change in place, but the difference is seen.
    for (const [place, reason] of [
      ["enum", "events.e: Type changes"],
    ] as const) {
      yield* save({ [place]: "FE" });
      expect(
        String(yield* Effect.flip(generate(root, "next", {}))),
        place,
      ).toContain(reason);
    }
    // Version 0.8.0 wrote the wrong character. The next migration corrects it.
    yield* fs.writeFileString(
      file,
      definitions("FF").replaceAll("\\xFF", "\uFFFD"),
    );
    yield* fs.remove(root, { recursive: true });
    expect((yield* generate(root, "old", {})).sql.join()).toContain(
      "DEFAULT '\uFFFD'",
    );
    yield* fs.writeFileString(
      file,
      definitions("FF")
        .replaceAll("\\xFF", "\uFFFD")
        .replace("\uFFFD", "\\xFF"),
    );
    expect((yield* generate(root, "corrected", {})).sql).toEqual([
      "ALTER TABLE events MODIFY COLUMN c String DEFAULT '\\xFF';",
    ]);
  }).pipe(Effect.provide(platform)),
);
it.live("tells column names with such bytes apart", () =>
  Effect.gen(function* () {
    const { root, fs, file } = yield* fixture;
    const save = (comment: string) =>
      fs.writeFileString(
        file,
        "CREATE TABLE s (`a\\xFF` UInt8, `a\\\\xFF` String, `a\uFFFD` Date, e Enum8('\\xFF' = 1)) ENGINE = MergeTree ORDER BY tuple();" +
          "CREATE TABLE d (`a\\xFF` UInt8, `a\\\\xFF` String, e Enum8('\\xFF' = 1)) ENGINE = MergeTree ORDER BY tuple() COMMENT '" +
          comment +
          "';" +
          "CREATE MATERIALIZED VIEW v TO d AS SELECT `a\\xFF`, `a\\\\xFF`, e FROM s;",
      );
    yield* save("one");
    expect((yield* generate(root, "first", {})).sql).toHaveLength(3);
    yield* save("two");
    expect((yield* generate(root, "next", {})).sql).toEqual([
      "ALTER TABLE d MODIFY COMMENT 'two';",
    ]);
    const before = yield* fs.readFileString(file);
    yield* fs.writeFileString(
      file,
      "CREATE TABLE i (`i\\xFF` UInt8, b UInt8, INDEX `x\\xFF` b TYPE minmax) ENGINE = MergeTree ORDER BY tuple();" +
        before,
    );
    yield* generate(root, "index", {});
    yield* fs.writeFileString(
      file,
      "CREATE TABLE i (`i\\xFF` UInt8, n UInt8, b UInt8) ENGINE = MergeTree ORDER BY tuple();" +
        before,
    );
    expect((yield* generate(root, "named", {})).sql).toEqual([
      "ALTER TABLE i DROP INDEX `x\\xFF`;",
      "ALTER TABLE i ADD COLUMN n UInt8 AFTER `i\\xFF`;",
    ]);
    yield* fs.writeFileString(
      file,
      "CREATE TABLE i (`i\\xFF` UInt8, n UInt8, `m\\xFF` UInt8, b UInt8, INDEX `y\\xFF` b TYPE minmax) ENGINE = MergeTree ORDER BY tuple();" +
        before,
    );
    expect((yield* generate(root, "added", {})).sql).toEqual([
      "ALTER TABLE i ADD COLUMN `m\\xFF` UInt8 AFTER n;",
      "ALTER TABLE i ADD INDEX `y\\xFF` b TYPE minmax GRANULARITY 1;",
    ]);
    // The parser's tree shows these and the column above as one name.
    for (const other of ["i\\xFE", "i\uFFFD"]) {
      const path = yield* createMigration(
        root,
        "alike",
        "ALTER TABLE i ADD COLUMN `" + other + "` UInt8;",
      );
      expect(
        String(yield* Effect.flip(Effect.flatMap(load(root), reconstruct))),
      ).toContain("Clickbox cannot tell these names apart.");
      yield* fs.remove(dirname(path), { recursive: true });
    }
    // Only text shows the columns of a query, so these two look the same.
    yield* fs.writeFileString(
      file,
      (yield* fs.readFileString(file)) +
        "CREATE TABLE d2 (`b\\xFF` UInt8, `b�` UInt8) ENGINE = MergeTree ORDER BY tuple();" +
        "CREATE MATERIALIZED VIEW v2 TO d2 AS SELECT `a\\xFF` AS `b\\xFF` FROM s;",
    );
    expect(String(yield* Effect.flip(generate(root, "both", {})))).toContain(
      "differ only in bytes that are not UTF-8",
    );
  }).pipe(Effect.provide(platform)),
);
it.live("keeps such bytes in ordinary views", () =>
  Effect.gen(function* () {
    const { root, fs, file } = yield* fixture;
    const type = (byte: string) => `Enum8('\\x${byte}' = 1)`;
    const tables = `CREATE TABLE s (id UInt8, \`a\\xFF\` String, e ${type("FF")}) ENGINE = MergeTree ORDER BY id;`;
    const views = (byte: string) => [
      `CREATE VIEW v AS SELECT \`a\\xFF\`, '\\x${byte}' AS \`b\\xFF\`, 'x' AS \`b\\xFE\` FROM s;`,
      // It reads the columns of v by their order.
      "CREATE VIEW w AS SELECT '' AS x, '' AS y, '' AS z UNION ALL SELECT * FROM v;",
      "CREATE VIEW u AS SELECT e FROM s;",
    ];
    const save = (...sql: string[]) =>
      fs.writeFileString(file, tables + sql.join(""));
    yield* save(...views("FF"));
    const { sql } = yield* generate(root, "first", {});
    expect(sql.join()).toContain("'\\xFF' AS `b\\xFF`");
    expect(sql.join()).not.toContain("\uFFFD");
    expect((yield* generate(root, "same", {})).sql).toEqual([]);
    yield* save(...views("FE"));
    const next = yield* generate(root, "next", {});
    expect(next.sql).toHaveLength(1);
    expect(next.sql[0]).toMatch(/^CREATE OR REPLACE VIEW v .*'\\xFE' AS/);

    const checked = Effect.gen(function* () {
      const replay = yield* openReplay();
      yield* replay.checked(yield* load(root));
    }).pipe(Effect.scoped);
    const refused = (sql: string) =>
      Effect.gen(function* () {
        const path = yield* createMigration(root, "refused", sql);
        const error = yield* Effect.match(checked, {
          onFailure: String,
          onSuccess: () => "accepted",
        });
        yield* fs.remove(dirname(path), { recursive: true });
        return error;
      });
    // Text shows the same types and names here.
    expect(
      yield* refused(`CREATE VIEW x (e ${type("FE")}) AS SELECT e FROM s;`),
    ).toContain("View x has e as Enum8('\\xFE' = 1), but its query returns");
    expect(
      yield* refused(
        "CREATE OR REPLACE VIEW v AS SELECT `a\\xFF`, 'x' AS `b\\xFE`, '' AS `b\\xFF` FROM s;",
      ),
    ).toContain("another order of columns");
    // A new column of q takes the place of a name that the query of r gives.
    const q = (column = "") =>
      "CREATE VIEW q AS SELECT `a\\xFF`" + column + " FROM s;";
    const r =
      "CREATE VIEW r AS SELECT `a\\xFF`, 'z' AS `n\\xFF` FROM q WHERE `n\\xFF` = 'z';";
    const wider = q(", 'n' AS `n\\xFF`");
    yield* save(...views("FE"), q(), r);
    yield* generate(root, "alias", {});
    expect(
      yield* refused(wider.replace("CREATE", "CREATE OR REPLACE")),
    ).toContain("View r reads q");
    yield* save(...views("FE"), wider, r);
    const both = yield* generate(root, "wider", {});
    expect(both.sql.join("\n")).toContain("CREATE OR REPLACE VIEW r");
    yield* createMigration(
      root,
      "declared",
      `CREATE VIEW x (e ${type("FF")}, \`a\\xFF\` String) AS SELECT e, \`a\\xFF\` FROM s;`,
    );
    yield* checked;
  }).pipe(Effect.provide(platform)),
);
it.live("adds and drops projections whose names have such bytes", () =>
  Effect.gen(function* () {
    const { root, fs, file } = yield* fixture;
    const save = (projections: string) =>
      fs.writeFileString(
        file,
        `CREATE TABLE p (id UInt8${projections}) ENGINE = MergeTree ORDER BY id;`,
      );
    yield* save(", PROJECTION `p\\xFF` (SELECT id ORDER BY id)");
    yield* generate(root, "first", {});
    yield* save(
      ", PROJECTION `p\\xFF` (SELECT id ORDER BY id), PROJECTION `q\\xFE` (SELECT id + 1 ORDER BY id)",
    );
    expect((yield* generate(root, "added", {})).sql).toEqual([
      "ALTER TABLE p ADD PROJECTION `q\\xFE` (SELECT id + 1 ORDER BY id);",
    ]);
    // It must not look like one that exists already, and be left out.
    const path = yield* createMigration(
      root,
      "alike",
      "ALTER TABLE p ADD PROJECTION IF NOT EXISTS `p\\xFE` (SELECT id ORDER BY id);",
    );
    expect(
      String(yield* Effect.flip(Effect.flatMap(load(root), reconstruct))),
    ).toContain("Clickbox cannot tell these names apart.");
    yield* fs.remove(dirname(path), { recursive: true });
    // This one does exist, also after its table has another name.
    const same = yield* createMigration(
      root,
      "same",
      `CREATE TABLE r (id UInt8, PROJECTION \`p\uFFFD\` (SELECT id ORDER BY id)) ENGINE = MergeTree ORDER BY id;
       RENAME TABLE r TO s;
       ALTER TABLE s ADD PROJECTION IF NOT EXISTS \`p\uFFFD\` (SELECT id ORDER BY id);
       ALTER TABLE p ADD PROJECTION IF NOT EXISTS \`p\\xFF\` (SELECT id ORDER BY id);`,
    );
    yield* Effect.flatMap(load(root), reconstruct);
    yield* fs.remove(dirname(same), { recursive: true });
    // Only the last of these names is there at the end.
    const add = (name: string) =>
      `ALTER TABLE p ADD PROJECTION IF NOT EXISTS \`${name}\` (SELECT id ORDER BY id);`;
    const drop = (name: string) => `ALTER TABLE p DROP PROJECTION \`${name}\`;`;
    for (const [last, message] of [
      [add("r\\xFE"), undefined],
      [add("r\\xFF"), "Projection p.r\\xFF already exists"],
      [drop("s\\xFF"), "p.s\\xFF"],
      [
        drop("r\\xFF").replace("`r", "IF EXISTS `r"),
        "No projection p.r\\xFF exists at this point, only one",
      ],
    ] as const) {
      const path = yield* createMigration(
        root,
        "sequence",
        [add("r\\xFF"), drop("r\\xFF"), add("r\\xFE"), last].join("\n"),
      );
      const result = yield* Effect.match(
        Effect.flatMap(load(root), reconstruct),
        { onFailure: String, onSuccess: () => undefined },
      );
      if (message) expect(result).toContain(message);
      else expect(result).toBeUndefined();
      yield* fs.remove(dirname(path), { recursive: true });
    }
    yield* save(", PROJECTION `p\\xFF` (SELECT id ORDER BY id)");
    expect((yield* generate(root, "dropped", {})).sql).toEqual([
      "ALTER TABLE p DROP PROJECTION `q\\xFE`;",
    ]);
  }).pipe(Effect.provide(platform)),
);
it.live("adds and drops indexes whose names have such bytes", () =>
  Effect.gen(function* () {
    const { root, fs } = yield* fixture;
    const add = (name: string) =>
      `ALTER TABLE i ADD INDEX IF NOT EXISTS \`${name}\` id TYPE minmax;`;
    const drop = (name: string) =>
      `ALTER TABLE i DROP INDEX IF EXISTS \`${name}\`;`;
    const first =
      "CREATE TABLE i (id UInt8, INDEX `x\\xFF` id TYPE minmax) ENGINE = MergeTree ORDER BY id;";
    for (const [sql, message] of [
      [[add("x\\xFF")], undefined],
      [[drop("x\\xFF"), add("x\\xFE"), add("x\\xFE")], undefined],
      // Such a statement would change something, so it must not be left out.
      [[add("x\\xFE")], "Index i.x\\xFE already exists"],
      [[drop("x\\xFE")], "No index i.x\\xFE exists at this point, only one"],
      [
        [drop("x\\xFF"), add("x\\xFE"), add("x\\xFF")],
        "Index i.x\\xFF already exists",
      ],
    ] as const) {
      const path = yield* createMigration(
        root,
        "indexes",
        [first, ...sql].join("\n"),
      );
      const result = yield* Effect.match(
        Effect.flatMap(load(root), reconstruct),
        { onFailure: String, onSuccess: () => undefined },
      );
      if (message) expect(result).toContain(message);
      else expect(result).toBeUndefined();
      yield* fs.remove(dirname(path), { recursive: true });
    }
  }).pipe(Effect.provide(platform)),
);
it.live("refuses duplicate definitions even in a different file", () =>
  Effect.gen(function* () {
    const { schema, fs, sql } = yield* fixture;
    yield* fs.writeFileString(join(schema, "also.sql"), sql);
    expect(String(yield* Effect.flip(definitions(schema)))).toContain(
      "Duplicate",
    );
  }).pipe(Effect.provide(platform)),
);

const query =
  "INSERT INTO dst SELECT id FROM src WHERE id >= {from:UInt64} AND id < {to:UInt64}";
it.effect.each([
  query.replace("dst", "other.dst"),
  query.replace("src", "other.src"),
  query.replace("id <", "other <"),
  query.replace("id <", "id <="),
  query.replace("AND", "OR"),
  query.replace("from:", "start:"),
  query + " UNION ALL SELECT id FROM src",
  query + " OR 1=1",
  query.replace("src", "src JOIN other USING id"),
])("rejects unsafe batch shape %s", (sql) =>
  Effect.gen(function* () {
    expect(validateBounds(yield* parseSql(sql), "src", "dst")).toBe(false);
  }),
);

it.live(
  "generates and replays tuple additions and detects nested scale drift",
  () =>
    Effect.gen(function* () {
      const { root, file, sql, fs } = yield* fixture;
      yield* generate(root, "initial", {});
      const next = sql.replace(
        "country String",
        "country String, payload Tuple(created DateTime64(6, 'UTC'), prices Array(Nullable(Decimal(18, 2))))",
      );
      yield* fs.writeFileString(file, next);
      const added = yield* generate(root, "payload", {});
      expect(added.sql[0]).toContain("ADD COLUMN payload Tuple(");
      expect((yield* generate(root, "noop", {})).path).toBeNull();
      yield* fs.writeFileString(file, next.replace("18, 2", "18, 3"));
      expect(
        String(yield* Effect.flip(generate(root, "changed", {}))),
      ).toContain("Type changes");
    }).pipe(Effect.provide(platform)),
);

it.live(
  "round-trips literal tokens, partition keys and an explicit primary key",
  () =>
    Effect.gen(function* () {
      const { fs, root, file } = yield* fixture;
      const table = (extra: string) =>
        "CREATE TABLE events (id UInt32, d Date" +
        extra +
        ") ENGINE=MergeTree PARTITION BY toYYYYMM(d) PRIMARY KEY id ORDER BY (id,d)";
      yield* fs.writeFileString(file, table(""));
      yield* generate(root, "init", {});
      yield* fs.writeFileString(
        file,
        table(
          ", label String DEFAULT 'a; b''s', n UInt64 DEFAULT 18446744073709551615, delta Int8 DEFAULT -128",
        ),
      );
      const result = yield* generate(root, "literals", {});
      expect(result.sql.join(" ")).toContain("18446744073709551615");
      expect((yield* generate(root, "again", {})).sql).toEqual([]);
    }).pipe(Effect.provide(platform)),
);

it.live.each([
  [
    "CREATE TABLE events (id UInt32,country String) ENGINE=MergeTree ORDER BY country",
    "rebuild_required",
  ],
  [
    "CREATE TABLE events (id UInt32,country String) ENGINE=MergeTree PARTITION BY id ORDER BY id",
    "rebuild_required",
  ],
  [
    "CREATE TABLE events (id UInt64,country String) ENGINE=MergeTree ORDER BY id",
    "rebuild_required",
  ],
  [
    "CREATE TABLE events (id UInt32,country String DEFAULT currentUser()) ENGINE=MergeTree ORDER BY id",
    "events.country: Clickbox can only change a DEFAULT to a quoted string or an integer.",
  ],
  [
    "CREATE TABLE events (id UInt32,country String CODEC(ZSTD) STATISTICS(uniq),INDEX i id TYPE minmax) ENGINE=MergeTree ORDER BY id COMMENT 'x'",
    "events: Clickbox cannot change these clauses on an existing table yet: STATISTICS (country).",
  ],
  [
    "CREATE TABLE events (id UInt32,country String,INDEX `a\\`b` id TYPE minmax) ENGINE=MergeTree ORDER BY id",
    "events: Unsupported index identifier.",
  ],
  [
    "CREATE TABLE events (id UInt32,country String MATERIALIZED 'x') ENGINE=MergeTree ORDER BY id",
    "events: Clickbox cannot change these clauses on an existing table yet: MATERIALIZED (country).",
  ],
  [
    "CREATE TABLE events (id UInt32,country String,n UInt8 DEFAULT 256) ENGINE=MergeTree ORDER BY id",
    "Unsupported",
  ],
  ["CREATE TABLE other (id UInt32) ENGINE=Memory", "automatic table deletion"],
])("leaves history unchanged for %s", ([sql, reason]) =>
  Effect.gen(function* () {
    const { fs, root, file } = yield* fixture;
    yield* generate(root, "init", {});
    yield* fs.writeFileString(file, sql!);
    const failure = yield* Effect.flip(
      generate(root, "unsafe", { destructive: true, rewrite: true }),
    );
    expect(String(failure)).toContain(reason);
    expect(yield* load(root)).toHaveLength(1);
  }).pipe(Effect.provide(platform)),
);

// [new column list, generated statements]
it.live.each<readonly [string, readonly string[]]>([
  [
    "id UInt32, country String, at DateTime DEFAULT now() COMMENT 'when' CODEC(Delta, ZSTD(3)) TTL at + INTERVAL 1 DAY",
    [
      "at DateTime DEFAULT now() COMMENT 'when' CODEC(Delta(4), ZSTD(3)) TTL at + toIntervalDay(1)",
    ],
  ],
  [
    "first String ALIAS upper(country), id UInt32, middle LowCardinality(String) DEFAULT 'a, b' STATISTICS(uniq), country String",
    [
      "`first` String ALIAS upper(country) FIRST",
      "middle LowCardinality(String) DEFAULT 'a, b' STATISTICS(uniq) AFTER id",
    ],
  ],
  // Columns that others use come first, and still end up in their place.
  [
    "c UInt32 MATERIALIZED b + 1, id UInt32, a UInt32 ALIAS c, country String, b UInt32 DEFAULT id",
    [
      "b UInt32 DEFAULT id",
      "c UInt32 MATERIALIZED b + 1 FIRST",
      "a UInt32 ALIAS c AFTER id",
    ],
  ],
  [
    "id UInt32, x UInt32 EPHEMERAL, y UInt32 DEFAULT x, country String, z UInt32 EPHEMERAL",
    [
      "x UInt32 EPHEMERAL COMMENT '' AFTER id",
      "y UInt32 DEFAULT x AFTER x",
      "z UInt32 EPHEMERAL",
    ],
  ],
  [
    "id UInt32, country String, kind Enum8('a' = 1, 'b' = 2) DEFAULT 'b', big String SETTINGS (max_compress_block_size = 1048576)",
    [
      "kind Enum8('a' = 1, 'b' = 2) DEFAULT 'b'",
      "big String SETTINGS (max_compress_block_size = 1048576)",
    ],
  ],
  [
    "id UInt32, country String, a Array(UInt8) DEFAULT [1, 2], m Map(String, Array(UInt8)) DEFAULT map('k', [3, 4]), e UInt8 EPHEMERAL defaultValueOfTypeName('UInt8') * id",
    [
      "a Array(UInt8) DEFAULT [1, 2]",
      "m Map(String, Array(UInt8)) DEFAULT map('k', [3, 4])",
      "e UInt8 EPHEMERAL defaultValueOfTypeName('UInt8') * id",
    ],
  ],
  [
    "id UInt32, country String, a UInt8 DEFAULT `settings` + `async` SETTINGS (max_compress_block_size = 1048576), `settings` UInt8, `async` UInt8 COMMENT 'é settings'",
    [
      "`settings` UInt8",
      "`async` UInt8 COMMENT 'é settings'",
      "a UInt8 DEFAULT `settings` + `async` SETTINGS (max_compress_block_size = 1048576) AFTER country",
    ],
  ],
  // A name can be dotted, or spelled like a clause.
  [
    "id UInt32, `n.k` Array(String), `n.v` Array(UInt8), x UInt8, country String, settings String, `after` String, `first` String, ttl String",
    [
      "`n.k` Array(String) AFTER id",
      "`n.v` Array(UInt8) AFTER `n.k`",
      "x UInt8 AFTER `n.v`",
      "`settings` String",
      "`after` String",
      "`first` String",
      "`ttl` String",
    ],
  ],
])("generates the full declarations in %s", ([columns, expected]) =>
  Effect.gen(function* () {
    const { fs, root, file } = yield* fixture;
    yield* generate(root, "init", {});
    yield* fs.writeFileString(
      file,
      `CREATE TABLE events (${columns}) ENGINE=MergeTree ORDER BY id`,
    );
    const { sql } = yield* generate(root, "columns", {});
    expect(sql).toEqual(
      expected.map((column) => `ALTER TABLE events ADD COLUMN ${column};`),
    );
    expect((yield* generate(root, "noop", {})).path).toBeNull();
  }).pipe(Effect.provide(platform)),
);

// [old clauses, new clauses, generated statements]
it.live.each<readonly [string, string, readonly string[], string?]>([
  [
    "country String",
    "country String, INDEX a id TYPE minmax, INDEX b lower(country) TYPE ngrambf_v1(3, 256, 2, 0) GRANULARITY 4",
    [
      "ADD INDEX a id TYPE minmax GRANULARITY 1",
      "ADD INDEX b lower(country) TYPE ngrambf_v1(3, 256, 2, 0) GRANULARITY 4",
    ],
  ],
  [
    "country String, INDEX b id TYPE minmax, INDEX d id TYPE set(5)",
    "country String, INDEX a id TYPE minmax, INDEX b id TYPE minmax, INDEX `c c` (id + 1, `settings`) TYPE minmax, INDEX d id TYPE set(5), `settings` UInt8",
    [
      "ADD COLUMN `settings` UInt8",
      "ADD INDEX a id TYPE minmax GRANULARITY 1 FIRST",
      "ADD INDEX `c c` (id + 1, `settings`) TYPE minmax GRANULARITY 1 AFTER b",
    ],
  ],
  // An index that changed is replaced.
  [
    "country String, INDEX a id TYPE minmax, INDEX b id TYPE minmax",
    "country String, INDEX a id TYPE minmax GRANULARITY 2, INDEX b id TYPE minmax",
    ["DROP INDEX a", "ADD INDEX a id TYPE minmax GRANULARITY 2 FIRST"],
  ],
  // The index goes before the column that it uses.
  [
    "country String, n UInt8, INDEX a n TYPE minmax",
    "country String",
    ["DROP INDEX a", "DROP COLUMN n"],
  ],
  // An index follows a rename by itself.
  [
    "country String, n UInt8, INDEX a (n + 1) TYPE minmax, INDEX b n TYPE minmax",
    "country String, m UInt8, INDEX a (m + 1) TYPE minmax, INDEX b m TYPE set(1)",
    [
      "DROP INDEX b",
      "RENAME COLUMN n TO m",
      "ADD INDEX b m TYPE set(1) GRANULARITY 1",
    ],
    "events.n=m",
  ],
  // Except for a field of the column, where ClickHouse refuses the rename.
  [
    "country String, a Tuple(b UInt32), INDEX i a.b TYPE minmax",
    "country String, m Tuple(b UInt32), INDEX i m.b TYPE minmax",
    [
      "DROP INDEX i",
      "RENAME COLUMN a TO m",
      "ADD INDEX i m.b TYPE minmax GRANULARITY 1",
    ],
    "events.a=m",
  ],
  [
    "country String, INDEX i (id + 9007199254740992) TYPE minmax",
    "country String, INDEX i (id + 9007199254740993) TYPE minmax",
    [
      "DROP INDEX i",
      "ADD INDEX i (id + 9007199254740993) TYPE minmax GRANULARITY 1",
    ],
  ],
])("generates index changes from %s to %s", ([old, next, expected, rename]) =>
  Effect.gen(function* () {
    const { fs, root, file } = yield* fixture;
    const write = (clauses: string) =>
      fs.writeFileString(
        file,
        `CREATE TABLE events (id UInt32, ${clauses}) ENGINE=MergeTree ORDER BY id`,
      );
    yield* write(old);
    yield* generate(root, "init", {});
    yield* write(next);
    const { sql } = yield* generate(root, "indexes", {
      destructive: true,
      ...(rename && { rename: [rename] }),
    });
    expect(sql).toEqual(
      expected.map((change) => `ALTER TABLE events ${change};`),
    );
    expect((yield* generate(root, "noop", {})).path).toBeNull();
  }).pipe(Effect.provide(platform)),
);

// [old clauses, new clauses, generated statements, rename]
it.live.each<
  readonly [
    readonly [string, string],
    readonly [string, string],
    readonly string[],
    string?,
  ]
>([
  [
    ["d Date", ""],
    ["d Date", "TTL d + INTERVAL 1 YEAR"],
    ["MODIFY TTL d + toIntervalYear(1)"],
  ],
  [
    ["d Date, `settings` UInt8", "TTL d + INTERVAL 1 YEAR"],
    [
      "d Date, `settings` UInt8",
      "TTL d + INTERVAL 1 MONTH DELETE WHERE `settings` = 1, d + INTERVAL 2 MONTH RECOMPRESS CODEC(ZSTD(3)) SETTINGS index_granularity = 8192",
    ],
    [
      "MODIFY TTL d + toIntervalMonth(1) WHERE `settings` = 1, d + toIntervalMonth(2) RECOMPRESS CODEC(ZSTD(3))",
    ],
  ],
  // The TTL goes before the column that it uses.
  [
    ["d Date", "TTL d + INTERVAL 1 YEAR"],
    ["", ""],
    ["REMOVE TTL", "DROP COLUMN d"],
  ],
  [
    ["d Date, x UInt8 TTL d", "TTL d + INTERVAL 1 YEAR"],
    ["e DateTime, x UInt8 TTL toDate(e)", "TTL e + INTERVAL 1 YEAR"],
    [
      "REMOVE TTL",
      "MODIFY COLUMN x REMOVE TTL",
      "DROP COLUMN d",
      "ADD COLUMN e DateTime AFTER id",
      "MODIFY COLUMN x TTL toDate(e)",
      "MODIFY TTL e + toIntervalYear(1)",
    ],
  ],
  // An old TTL must not run when the other one changes.
  [
    ["d Date, x UInt8", "TTL d"],
    ["d Date, x UInt8 TTL d + INTERVAL 50 YEAR", "TTL d + INTERVAL 50 YEAR"],
    [
      "REMOVE TTL",
      "MODIFY COLUMN x TTL d + toIntervalYear(50)",
      "MODIFY TTL d + toIntervalYear(50)",
    ],
  ],
  // Columns go after the columns that use them.
  [
    ["d Date, e Date TTL d", "TTL e"],
    ["", ""],
    ["REMOVE TTL", "DROP COLUMN e", "DROP COLUMN d"],
  ],
  [
    ["d Date, x UInt32", "TTL d + toIntervalDay(x)"],
    ["d Date, x UInt64", "TTL d"],
    ["REMOVE TTL", "MODIFY COLUMN x UInt64", "MODIFY TTL d"],
  ],
  // A name can be spelled like a clause.
  [
    ["TTL UInt32, d Date, x UInt32 DEFAULT TTL + 1", ""],
    ["TTL UInt32, d Date, x UInt32 DEFAULT TTL + 1 TTL d", ""],
    ["MODIFY COLUMN x TTL d"],
  ],
  [
    ["COMMENT Date, x UInt32", ""],
    [
      "COMMENT Date, x UInt32",
      "TTL toDate(COMMENT) + INTERVAL 2 DAY DELETE WHERE COMMENT > '2020-01-01'",
    ],
    [
      "MODIFY TTL toDate(COMMENT) + toIntervalDay(2) WHERE COMMENT > '2020-01-01'",
    ],
  ],
  [
    ["d Date, x UInt8 DEFAULT 7 CODEC(ZSTD) TTL d, y String", ""],
    [
      "d Date, x UInt8 DEFAULT 7 CODEC(ZSTD), y String TTL d SETTINGS (max_compress_block_size = 1048576)",
      "",
    ],
    [],
  ],
  [
    ["d Date, x UInt8 DEFAULT 7 CODEC(ZSTD) TTL d, y String", ""],
    ["d Date, x UInt8 DEFAULT 7 CODEC(ZSTD), y String TTL d + 1", ""],
    ["MODIFY COLUMN x REMOVE TTL", "MODIFY COLUMN y TTL d + 1"],
  ],
  // An old TTL must not run under the new settings.
  [
    ["d Date", "TTL d SETTINGS ttl_only_drop_parts = 1"],
    ["d Date", "TTL d + INTERVAL 1 YEAR"],
    [
      "REMOVE TTL",
      "RESET SETTING ttl_only_drop_parts",
      "MODIFY TTL d + toIntervalYear(1)",
    ],
  ],
  // ClickHouse refuses to rename a column if a TTL uses a field of it.
  [
    ["d Tuple(day Date), x UInt8 TTL d.day", "TTL d.day"],
    ["e Tuple(day Date), x UInt8 TTL e.day", "TTL e.day + INTERVAL 1 DAY"],
    [
      "REMOVE TTL",
      "MODIFY COLUMN x REMOVE TTL",
      "RENAME COLUMN d TO e",
      "MODIFY COLUMN x TTL e.day",
      "MODIFY TTL e.day + toIntervalDay(1)",
    ],
    "events.d=e",
  ],
  // A TTL follows a rename by itself.
  [
    ["d Date, x UInt8 TTL d", "TTL d + INTERVAL 1 YEAR"],
    ["day Date, x UInt8 TTL day", "TTL day + INTERVAL 2 YEAR"],
    ["RENAME COLUMN d TO day", "MODIFY TTL day + toIntervalYear(2)"],
    "events.d=day",
  ],
])("generates TTL changes from %j to %j", ([old, next, expected, rename]) =>
  Effect.gen(function* () {
    const { fs, root, file } = yield* fixture;
    const write = ([columns, storage]: readonly [string, string]) =>
      fs.writeFileString(
        file,
        `CREATE TABLE events (id UInt32${columns && ", " + columns}) ENGINE=MergeTree ORDER BY id ${storage}`,
      );
    yield* write(old);
    yield* generate(root, "init", {});
    yield* write(next);
    const result = generate(root, "ttl", {
      destructive: true,
      rewrite: true,
      noRename: true,
      ...(rename && { rename: [rename] }),
    });
    if (!expected.length) {
      expect(String(yield* Effect.flip(result))).toContain(
        "column SETTINGS (y)",
      );
      return;
    }
    expect((yield* result).sql).toEqual(
      expected.map((change) => `ALTER TABLE events ${change};`),
    );
    expect((yield* generate(root, "noop", {})).path).toBeNull();
  }).pipe(Effect.provide(platform)),
);

// [old columns and storage, new ones, generated statements, rename]
it.live.each<
  readonly [
    readonly [string, string?],
    readonly [string, string?],
    readonly string[],
    string?,
  ]
>([
  [
    ["id UInt32, s String, d Date CODEC(Delta, ZSTD(1))"],
    [
      "id UInt32 CODEC(Delta, LZ4), s String COMMENT 'é \\'CODEC(LZ4)\\', x' CODEC(ZSTD(5)), d Date",
      "COMMENT 'it''s'",
    ],
    [
      "MODIFY COLUMN id CODEC(Delta(4), LZ4)",
      "MODIFY COLUMN s CODEC(ZSTD(5))",
      "COMMENT COLUMN s 'é \\'CODEC(LZ4)\\', x'",
      "MODIFY COLUMN d REMOVE CODEC",
      "MODIFY COMMENT 'it\\'s'",
    ],
  ],
  [
    ["id UInt32 COMMENT 'a', s String COMMENT 'b'", "COMMENT 'c'"],
    ["id UInt32, s String COMMENT ''"],
    ["COMMENT COLUMN id ''", "COMMENT COLUMN s ''", "MODIFY COMMENT ''"],
  ],
  // The comment of a computed column can change too, next to other clauses.
  [
    [
      "id UInt32, a UInt32 ALIAS id + 1, m UInt32 MATERIALIZED id * 2 TTL toDate(id), e UInt8 EPHEMERAL",
      "SETTINGS ttl_only_drop_parts = 1",
    ],
    [
      "id UInt32, a UInt32 ALIAS id + 1 COMMENT 'a', m UInt32 MATERIALIZED id * 2 CODEC(T64, LZ4) TTL toDate(id), e UInt8 EPHEMERAL COMMENT 'e'",
      "SETTINGS ttl_only_drop_parts = 1 COMMENT 'SETTINGS a = 1'",
    ],
    [
      "COMMENT COLUMN a 'a'",
      "MODIFY COLUMN m CODEC(T64, LZ4)",
      "COMMENT COLUMN e 'e'",
      "MODIFY COMMENT 'SETTINGS a = 1'",
    ],
  ],
  // A codec follows a rename by itself.
  [
    ["id UInt32, s String CODEC(ZSTD(3)) COMMENT 'x', t UInt8 CODEC(LZ4)"],
    ["id UInt32, r String CODEC(ZSTD(3)) COMMENT 'y', t UInt8 CODEC(LZ4)"],
    ["RENAME COLUMN s TO r", "COMMENT COLUMN r 'y'"],
    "events.s=r",
  ],
  // The engine writes the width of the type into the codec.
  [
    ["id UInt32, n UInt16 DEFAULT 1 + 1 CODEC(Delta, LZ4)"],
    ["id UInt32, n UInt32 DEFAULT 1 + 1 CODEC(Delta, LZ4)"],
    ["MODIFY COLUMN n UInt32", "MODIFY COLUMN n CODEC(Delta(4), LZ4)"],
  ],
  [
    ["id UInt32, n UInt16 CODEC(T64) COMMENT 'n'"],
    ["id UInt32, n UInt32 CODEC(T64) COMMENT 'n'"],
    ["MODIFY COLUMN n UInt32"],
  ],
  // ClickHouse keeps an empty comment from CREATE but not from ALTER.
  [
    ["id UInt32", "COMMENT 'old'"],
    ["id UInt32", "COMMENT ''"],
    ["MODIFY COMMENT ''"],
  ],
  [
    ["id UInt32", "COMMENT ''"],
    ["id UInt32", "COMMENT 'a\\nb'"],
    ["MODIFY COMMENT 'a\\nb'"],
  ],
  // Names can be spelled like an operator or a clause.
  [
    [
      "id UInt32, and UInt32, CASE UInt32, n UInt32 DEFAULT and, m UInt32 MATERIALIZED CASE",
    ],
    [
      "id UInt32, and UInt32, CASE UInt32, n UInt32 DEFAULT and CODEC(LZ4), m UInt32 MATERIALIZED CASE COMMENT 'x' CODEC(T64('bit'), LZ4)",
    ],
    [
      "MODIFY COLUMN n CODEC(LZ4)",
      "MODIFY COLUMN m CODEC(T64('bit'), LZ4)",
      "COMMENT COLUMN m 'x'",
    ],
  ],
  [
    [
      "id UInt32, and UInt32, CASE UInt32, n UInt32 DEFAULT id + and, m UInt32 DEFAULT CASE, c UInt32 DEFAULT CASE WHEN id > 1 THEN and ELSE CASE END",
    ],
    [
      "id UInt32, and UInt32, CASE UInt32, n UInt32 DEFAULT id + and COMMENT 'n', m UInt32 DEFAULT CASE COMMENT 'm' CODEC(LZ4), c UInt32 DEFAULT CASE WHEN id > 1 THEN and ELSE CASE END CODEC(LZ4)",
    ],
    [
      "COMMENT COLUMN n 'n'",
      "MODIFY COLUMN m CODEC(LZ4)",
      "COMMENT COLUMN m 'm'",
      "MODIFY COLUMN c CODEC(LZ4)",
    ],
  ],
  // An unchanged TTL does not run again.
  [
    [
      "id UInt32, AND UInt32, CASE UInt32, d Date, n UInt32 DEFAULT id + AND TTL d, m UInt32 DEFAULT CASE TTL d + toIntervalDay(3), e UInt8 EPHEMERAL 1 TTL d",
      "TTL d + toIntervalDay(id + AND)",
    ],
    [
      "id UInt32, AND UInt32, CASE UInt32, d Date, n UInt32 DEFAULT id + AND CODEC(LZ4) TTL d, m UInt32 DEFAULT CASE COMMENT 'm' CODEC(LZ4) TTL d + toIntervalDay(3), e UInt8 EPHEMERAL 1 COMMENT 'e' TTL d",
      "TTL d + toIntervalDay(id + AND) COMMENT 't'",
    ],
    [
      "MODIFY COLUMN n CODEC(LZ4)",
      "MODIFY COLUMN m CODEC(LZ4)",
      "COMMENT COLUMN m 'm'",
      "COMMENT COLUMN e 'e'",
      "MODIFY COMMENT 't'",
    ],
  ],
  [
    [
      "id UInt32, AND UInt32, d Date, n UInt32 DEFAULT id + AND CODEC(LZ4) TTL d",
    ],
    ["id UInt32, AND UInt32, d Date, n UInt32 DEFAULT id + AND TTL d"],
    ["MODIFY COLUMN n REMOVE CODEC"],
  ],
  // ClickHouse writes a negative level as a number that a double rounds.
  [
    ["id UInt32 CODEC(ZSTD(-1)), n UInt32"],
    ["id UInt32 CODEC(ZSTD(-2)), n UInt32 CODEC(ZSTD(-1)) COMMENT 'a\\0b'"],
    [
      "MODIFY COLUMN id CODEC(ZSTD(18446744073709551614))",
      "MODIFY COLUMN n CODEC(ZSTD(18446744073709551615))",
      "COMMENT COLUMN n 'a\\0b'",
    ],
  ],
  [
    ["id UInt32, codec String, comment String DEFAULT codec"],
    [
      "id UInt32, codec String CODEC(ZSTD(3)), comment String DEFAULT codec COMMENT 'c'",
    ],
    ["MODIFY COLUMN codec CODEC(ZSTD(3))", "COMMENT COLUMN comment 'c'"],
  ],
])(
  "generates codec and comment changes from %j to %j",
  ([old, next, expected, rename]) =>
    Effect.gen(function* () {
      const { fs, root, file } = yield* fixture;
      const write = ([columns, tail = ""]: readonly [string, string?]) =>
        fs.writeFileString(
          file,
          `CREATE TABLE events (${columns}) ENGINE=MergeTree ORDER BY id ${tail}`,
        );
      yield* write(old);
      yield* generate(root, "init", {});
      yield* write(next);
      const result = yield* generate(root, "codecs", {
        rewrite: true,
        ...(rename && { rename: [rename] }),
      });
      expect(result.sql).toEqual(
        expected.map((change) => `ALTER TABLE events ${change};`),
      );
      expect(result.destructive).toBe(false);
      expect((yield* generate(root, "noop", {})).path).toBeNull();
    }).pipe(Effect.provide(platform)),
);

// [old settings, new settings, generated statements]
it.live.each<readonly [string, string, readonly string[]]>([
  [
    "",
    "SETTINGS ttl_only_drop_parts = 1, merge_with_ttl_timeout = 3600",
    ["MODIFY SETTING merge_with_ttl_timeout = 3600, ttl_only_drop_parts = 1"],
  ],
  [
    "SETTINGS parts_to_throw_insert = 500, ttl_only_drop_parts = 1, min_rows_for_wide_part = 7",
    "SETTINGS parts_to_throw_insert = 600, min_rows_for_wide_part = 7",
    [
      "MODIFY SETTING parts_to_throw_insert = 600",
      "RESET SETTING ttl_only_drop_parts",
    ],
  ],
  [
    "",
    "SETTINGS default_compression_codec = 'ZSTD(3)', min_age_to_force_merge_seconds = 10",
    [
      "MODIFY SETTING default_compression_codec = 'ZSTD(3)', min_age_to_force_merge_seconds = 10",
    ],
  ],
  // These are the values that the embedded engine writes by itself.
  [
    "",
    "SETTINGS default_compression_codec = 'LZ4', auto_statistics_types = ''",
    [
      "MODIFY SETTING auto_statistics_types = '', default_compression_codec = 'LZ4'",
    ],
  ],
  [
    "SETTINGS default_compression_codec = 'LZ4', auto_statistics_types = ''",
    "",
    ["RESET SETTING auto_statistics_types, default_compression_codec"],
  ],
  ["SETTINGS ttl_only_drop_parts", "SETTINGS ttl_only_drop_parts = true", []],
  [
    "SETTINGS ttl_only_drop_parts = 1, parts_to_throw_insert = 500",
    "SETTINGS parts_to_throw_insert = 500, ttl_only_drop_parts = 1",
    [],
  ],
  [
    "SETTINGS index_granularity = 8192",
    "TTL d SETTINGS index_granularity = 8192, ttl_only_drop_parts = 1",
    ["MODIFY SETTING ttl_only_drop_parts = 1", "MODIFY TTL d"],
  ],
])("generates setting changes from %s to %s", ([old, next, expected]) =>
  Effect.gen(function* () {
    const { fs, root, file } = yield* fixture;
    const write = (tail: string) =>
      fs.writeFileString(
        file,
        `CREATE TABLE events (id UInt32, d Date) ENGINE=MergeTree ORDER BY id ${tail}`,
      );
    yield* write(old);
    yield* generate(root, "init", {});
    yield* write(next);
    const { sql, changes } = yield* generate(root, "settings", {
      destructive: true,
    });
    expect(sql).toEqual(
      expected.map((change) => `ALTER TABLE events ${change};`),
    );
    for (const change of changes)
      if (change.kind.endsWith("Setting"))
        expect(change).toMatchObject({
          compatibility: "behavioral",
          dataImpact: "none",
          approval: false,
        });
    expect((yield* generate(root, "noop", {})).path).toBeNull();
  }).pipe(Effect.provide(platform)),
);

it.live.each([
  [
    "MergeTree ORDER BY id SETTINGS index_granularity = 1024",
    "events: rebuild_required: SETTINGS (index_granularity) can only be set when a table is created.",
  ],
  [
    "MergeTree ORDER BY id SETTINGS add_minmax_index_for_numeric_columns = 1",
    "(add_minmax_index_for_numeric_columns can only be set when a table is created)",
  ],
  // The embedded engine accepts this, unlike servers.
  [
    "MergeTree ORDER BY id SETTINGS enable_block_number_column = 1",
    "events: rebuild_required: SETTINGS (enable_block_number_column) can only be set when a table is created.",
  ],
])("refuses to change a fixed setting in %s", ([engine, reason]) =>
  Effect.gen(function* () {
    const { fs, root, file } = yield* fixture;
    const table = "CREATE TABLE events (id UInt32) ENGINE = ";
    yield* fs.writeFileString(file, table + "MergeTree ORDER BY id");
    yield* generate(root, "init", {});
    yield* fs.writeFileString(file, table + engine);
    expect(String(yield* Effect.flip(generate(root, "set", {})))).toContain(
      reason,
    );
    expect(yield* load(root)).toHaveLength(1);
  }).pipe(Effect.provide(platform)),
);

it.live("limiting a Memory table is destructive, and cannot be reset", () =>
  Effect.gen(function* () {
    const { fs, root, file } = yield* fixture;
    const table = "CREATE TABLE events (id UInt32) ENGINE = Memory";
    yield* fs.writeFileString(file, table);
    yield* generate(root, "init", {});
    yield* fs.writeFileString(file, table + " SETTINGS max_rows_to_keep = 9");
    expect(String(yield* Effect.flip(generate(root, "limit", {})))).toContain(
      "events: changing a setting of a Memory table deletes the rows beyond its limits.",
    );
    const { changes } = yield* generate(root, "limit", { destructive: true });
    expect(changes).toMatchObject([
      { kind: "modifySetting", dataImpact: "destructive", approval: true },
    ]);
    // Any other setting applies the limit again.
    yield* fs.writeFileString(
      file,
      table + " SETTINGS max_rows_to_keep = 9, compress = 1",
    );
    expect(
      (yield* generate(root, "compress", { destructive: true })).changes,
    ).toMatchObject([
      { kind: "modifySetting", dataImpact: "destructive", approval: true },
    ]);
    yield* fs.writeFileString(file, table);
    expect(String(yield* Effect.flip(generate(root, "reset", {})))).toContain(
      "ClickHouse cannot reset the settings of a Memory table (compress, max_rows_to_keep).",
    );
  }).pipe(Effect.provide(platform)),
);

it.live.each<readonly [string, string, string]>([
  [
    "x UInt8 TTL d, z UInt8 TTL d",
    "TTL d DELETE WHERE x = 0 AND z = 1",
    "events.x: Cannot change several TTLs at once, because the table TTL uses this column.",
  ],
  [
    "x UInt8 TTL d, z UInt8 TTL d + x",
    "",
    "events.x: Cannot change several TTLs at once, because the TTL of z uses this column.",
  ],
  [
    "x UInt8 TTL d, z UInt8 DEFAULT x TTL d",
    "",
    "events.x: Cannot change several TTLs at once, because the DEFAULT of z uses this column.",
  ],
])("refuses TTLs that affect each other in %s %s", ([columns, ttl, reason]) =>
  Effect.gen(function* () {
    const { fs, root, file } = yield* fixture;
    const table = (list: string) =>
      `CREATE TABLE events (id UInt32, d Date, ${list}) ENGINE=MergeTree ORDER BY id ${ttl}`;
    yield* fs.writeFileString(
      file,
      table(columns.replace(/ TTL d( \+ x)?/g, "")),
    );
    yield* generate(root, "init", {});
    yield* fs.writeFileString(file, table(columns));
    const failure = yield* Effect.flip(
      generate(root, "ttl", { destructive: true }),
    );
    expect(String(failure)).toContain(reason);
    // One at a time, the user can review each step.
    yield* fs.writeFileString(file, table(columns.replace(" TTL d", "")));
    expect(
      (yield* generate(root, "one", { destructive: true })).sql,
    ).toHaveLength(1);
  }).pipe(Effect.provide(platform)),
);

it.live.each(["TTL", "KEY", "SET", "`WHERE`"])(
  "adds a TTL to a table whose key is named %s",
  (key) =>
    Effect.gen(function* () {
      const { fs, root, file } = yield* fixture;
      const table = `CREATE TABLE events (${key} UInt32, d Date) ENGINE=MergeTree ORDER BY ${key}`;
      yield* fs.writeFileString(file, table);
      yield* generate(root, "init", {});
      yield* fs.writeFileString(file, table + " TTL d");
      expect((yield* generate(root, "ttl", { destructive: true })).sql).toEqual(
        ["ALTER TABLE events MODIFY TTL d;"],
      );
    }).pipe(Effect.provide(platform)),
);

it.live("a new TTL needs --allow-destructive, and removing it does not", () =>
  Effect.gen(function* () {
    const { fs, root, file } = yield* fixture;
    const table =
      "CREATE TABLE events (id UInt32, d Date) ENGINE=MergeTree ORDER BY id";
    yield* fs.writeFileString(file, table);
    yield* generate(root, "init", {});
    yield* fs.writeFileString(file, table + " TTL d + INTERVAL 1 YEAR");
    expect(String(yield* Effect.flip(generate(root, "add", {})))).toContain(
      "events: rows that have expired will be deleted.",
    );
    const { changes } = yield* generate(root, "add", { destructive: true });
    expect(changes).toMatchObject([
      { kind: "modifyTTL", dataImpact: "destructive", approval: true },
    ]);
    yield* fs.writeFileString(file, table);
    expect((yield* generate(root, "remove", {})).changes).toMatchObject([
      { kind: "removeTTL", dataImpact: "none", approval: false },
    ]);
  }).pipe(Effect.provide(platform)),
);

it.live.each(["`a\\`b`", "`a\\\\b`"])("refuses to drop the index %s", (name) =>
  Effect.gen(function* () {
    const { fs, root, file } = yield* fixture;
    const table = (index: string) =>
      `CREATE TABLE events (id UInt32${index}) ENGINE=MergeTree ORDER BY id`;
    yield* fs.writeFileString(file, table(`, INDEX ${name} id TYPE minmax`));
    yield* generate(root, "init", {});
    yield* fs.writeFileString(file, table(""));
    const failure = yield* Effect.flip(generate(root, "drop", {}));
    expect(String(failure)).toContain("Unsupported index identifier.");
  }).pipe(Effect.provide(platform)),
);

it.live("sees a quoted setting that repeats an embedded default", () =>
  Effect.gen(function* () {
    const { fs, root, file, sql } = yield* fixture;
    yield* generate(root, "init", {});
    yield* fs.writeFileString(
      file,
      sql.replace(";", " SETTINGS `default_compression_codec` = 'LZ4';"),
    );
    expect((yield* generate(root, "codec", {})).sql).toEqual([
      "ALTER TABLE events MODIFY SETTING default_compression_codec = 'LZ4';",
    ]);
  }).pipe(Effect.provide(platform)),
);

it.live.each(["", " SETTINGS default_compression_codec = 'LZ4'"])(
  "a CREATE that is skipped does not describe the table with%s",
  (settings) =>
    Effect.gen(function* () {
      const other = settings
        ? ""
        : " SETTINGS default_compression_codec = 'LZ4'";
      const create = (guard: string, tail: string) =>
        `CREATE TABLE ${guard}t (id UInt32) ENGINE=MergeTree ORDER BY id${tail}`;
      const steps = (sql: readonly string[]) =>
        Effect.forEach(sql, (sql, i) =>
          Effect.map(classifyMigration(sql), (step) => ({
            ...step,
            sql,
            path: String(i),
            digest: "test",
          })),
        );
      const first = create("", settings);
      const skipped = create("IF NOT EXISTS ", other);
      const expected = yield* reconstruct(yield* steps([first]));
      expect(expected[0]!.sql.includes("default_compression_codec")).toBe(
        settings !== "",
      );
      expect(yield* reconstruct(yield* steps([first, skipped]))).toEqual(
        expected,
      );
      // After a drop, the same statement does create the table.
      expect(
        yield* reconstruct(yield* steps([first, "DROP TABLE t", skipped])),
      ).toEqual(yield* reconstruct(yield* steps([skipped])));
    }).pipe(Effect.provide(platform)),
);

it.live("a table rename names the other clause that changed", () =>
  Effect.gen(function* () {
    const { fs, root, file, sql } = yield* fixture;
    yield* generate(root, "init", {});
    yield* fs.writeFileString(
      file,
      sql
        .replace("events", "logs")
        .replace("String", "String STATISTICS(uniq)"),
    );
    const error = yield* Effect.flip(
      generate(root, "rename", { renameTable: ["events=logs"] }),
    );
    expect(String(error)).toContain(
      "Apply edits separately. Clickbox cannot change these clauses on an existing table yet: STATISTICS (country).",
    );
  }).pipe(Effect.provide(platform)),
);

it.live("removes a view only when it is named and approved", () =>
  Effect.gen(function* () {
    const { root, fs, schema } = yield* fixture;
    const view = join(schema, "countries.sql");
    yield* fs.writeFileString(
      view,
      "CREATE TABLE countries (country String) ENGINE=MergeTree ORDER BY country; CREATE MATERIALIZED VIEW by_country TO countries AS SELECT country FROM events;",
    );
    yield* generate(root, "initial", {});
    yield* fs.writeFileString(
      view,
      "CREATE TABLE countries (country String) ENGINE=MergeTree ORDER BY country;",
    );
    const refused = (options: Parameters<typeof generate>[2]) =>
      Effect.map(Effect.flip(generate(root, "remove", options)), String);
    // A deleted or renamed file must not be enough, even in a preview.
    for (const options of [{}, { preview: true }, { destructive: true }])
      expect(yield* refused(options)).toContain(
        "Refusing automatic view deletion. Specify --drop-view name explicitly.",
      );
    expect(yield* refused({ dropView: ["by_country"] })).toContain(
      "new source rows will no longer reach the destination",
    );
    expect(
      yield* refused({ destructive: true, dropView: ["by_country", "none"] }),
    ).toContain("Unused table rename, table drop or view drop hints.");
    expect(
      yield* refused({ destructive: true, dropView: ["none", "none"] }),
    ).toContain("Duplicate hints.");
    expect(yield* load(root)).toHaveLength(3);
    const removed = yield* generate(root, "remove", {
      destructive: true,
      dropView: ["by_country"],
    });
    expect(removed).toMatchObject({
      sql: ["DROP VIEW by_country;"],
      destructive: true,
    });
    expect((yield* generate(root, "noop", {})).path).toBeNull();
  }).pipe(Effect.provide(platform)),
);

it.live("generates changes to a view that refreshes", () =>
  Effect.gen(function* () {
    const { fs, root, file } = yield* fixture;
    const tables =
      "CREATE TABLE s (id UInt32, x UInt32) ENGINE=ReplacingMergeTree ORDER BY id; CREATE TABLE t (id UInt32) ENGINE=MergeTree ORDER BY id;";
    const write = (view: string) =>
      fs.writeFileString(file, tables + " CREATE MATERIALIZED VIEW v " + view);
    const change = (options = {}) => generate(root, "change", options);
    yield* write("REFRESH EVERY 24 HOUR APPEND TO t AS SELECT id FROM s");
    const created = yield* change();
    // The definition cannot say EMPTY, so the migration does.
    expect(created.sql.at(-1)).toBe(
      "CREATE MATERIALIZED VIEW v REFRESH EVERY 1 DAY APPEND TO t (`id` UInt32) EMPTY AS SELECT id FROM s;",
    );
    expect(created.risks.join()).toContain("Remove EMPTY to also run it");
    yield* write("REFRESH EVERY 1 DAY APPEND TO t EMPTY AS SELECT id FROM s");
    expect((yield* change()).path).toBeNull();
    yield* write(
      "REFRESH EVERY 2 HOUR SETTINGS refresh_retries = 5 APPEND TO t AS SELECT id FROM s",
    );
    expect((yield* change()).sql).toEqual([
      "ALTER TABLE v MODIFY REFRESH EVERY 2 HOUR SETTINGS refresh_retries = 5 APPEND;",
    ]);
    yield* write(
      "REFRESH AFTER 1 HOUR APPEND TO t AS SELECT id FROM s FINAL WHERE x > 1",
    );
    expect(String(yield* Effect.flip(change()))).toContain(
      "v: View transformation changed.",
    );
    expect((yield* change({ preserve: true })).sql).toEqual([
      "ALTER TABLE v MODIFY REFRESH AFTER 1 HOUR APPEND;",
      "ALTER TABLE v MODIFY QUERY SELECT id FROM s FINAL WHERE x > 1;",
    ]);
    yield* fs.writeFileString(file, tables);
    const removal = { dropView: ["v"], preserve: true, destructive: true };
    // Look at the plan only. The next change starts from the view again.
    const removed = yield* generate(root, "remove", removal);
    expect(removed.risks.join()).toContain(
      "v: the view stops adding rows to its table.",
    );
    yield* fs.remove(dirname(removed.path!), { recursive: true });
    // It becomes another kind of view.
    yield* write("TO t AS SELECT id FROM s WHERE x > 1");
    expect((yield* change({ preserve: true, destructive: true })).sql).toEqual([
      "DROP VIEW v;",
      "CREATE MATERIALIZED VIEW v TO t (`id` UInt32) AS SELECT id FROM s WHERE x > 1;",
    ]);
    expect((yield* change()).path).toBeNull();
  }).pipe(Effect.provide(platform)),
);

// [old query, new query, new tables, generated statements]
const viewTables = (s: string, t: string) =>
  `CREATE TABLE s (id UInt32${s}) ENGINE=MergeTree ORDER BY id; CREATE TABLE t (id UInt32, n UInt64${t}) ENGINE=SummingMergeTree ORDER BY id;`;
it.live.each<
  readonly [
    string,
    readonly [string, string, string],
    readonly [string, string, string],
    readonly string[],
  ]
>([
  [
    "a new filter",
    [", x UInt32", "", "TO t AS SELECT id, count() AS n FROM s GROUP BY id"],
    [
      ", x UInt32",
      "",
      "TO t AS SELECT id, count() AS n FROM s WHERE x > 1 AND `x` != 7 GROUP BY id",
    ],
    [
      "ALTER TABLE v MODIFY QUERY SELECT id, count() AS n FROM s WHERE (x > 1) AND (x != 7) GROUP BY id;",
    ],
  ],
  [
    "a column with the name of a clause",
    [
      ", settings UInt32",
      "",
      "TO t AS SELECT id, count() AS n FROM s GROUP BY id",
    ],
    [
      ", settings UInt32",
      "",
      "TO t AS SELECT id, sum(settings) AS n FROM s WHERE settings > 1 GROUP BY id",
    ],
    [
      "ALTER TABLE v MODIFY QUERY SELECT id, sum(`settings`) AS n FROM s WHERE `settings` > 1 GROUP BY id;",
    ],
  ],
  [
    "a column that the view starts to use",
    ["", "", "TO t AS SELECT id, count() AS n FROM s GROUP BY id"],
    [
      ", x UInt32",
      ", x UInt64",
      "TO t AS SELECT id, count() AS n, sum(x) AS x FROM s GROUP BY id",
    ],
    [
      "ALTER TABLE s ADD COLUMN x UInt32;",
      "ALTER TABLE t ADD COLUMN x UInt64;",
      "ALTER TABLE v MODIFY QUERY SELECT id, count() AS n, sum(x) AS x FROM s GROUP BY id;",
    ],
  ],
  [
    "a column that the view stops using",
    [
      ", x UInt32",
      ", x UInt64",
      "TO t AS SELECT id, count() AS n, sum(x) AS x FROM s GROUP BY id",
    ],
    ["", "", "TO t AS SELECT id, count() AS n FROM s GROUP BY id"],
    [
      "ALTER TABLE v MODIFY QUERY SELECT id, count() AS n FROM s GROUP BY id;",
      "ALTER TABLE s DROP COLUMN x;",
      "ALTER TABLE t DROP COLUMN x;",
    ],
  ],
  // Neither order works here, so the view is replaced.
  [
    "one column for another",
    [", x UInt32", "", "TO t AS SELECT id, sum(x) AS n FROM s GROUP BY id"],
    [", y UInt64", "", "TO t AS SELECT id, sum(y) AS n FROM s GROUP BY id"],
    [
      "DROP VIEW v;",
      "ALTER TABLE s DROP COLUMN x;",
      "ALTER TABLE s ADD COLUMN y UInt64;",
      "CREATE MATERIALIZED VIEW v TO t (`id` UInt32, `n` UInt64) AS SELECT id, sum(y) AS n FROM s GROUP BY id;",
    ],
  ],
  // MODIFY QUERY infers the columns, so a declared list cannot stay.
  [
    "a declared column list",
    ["", "", "TO t AS SELECT id, count() AS n FROM s GROUP BY id"],
    [
      "",
      "",
      "TO t (id UInt32, n UInt32) AS SELECT id, count() AS n FROM s GROUP BY id",
    ],
    [
      "DROP VIEW v;",
      "CREATE MATERIALIZED VIEW v TO t (`id` UInt32, `n` UInt32) AS SELECT id, count() AS n FROM s GROUP BY id;",
    ],
  ],
])("changes a view for %s", ([, old, next, expected]) =>
  Effect.gen(function* () {
    const { fs, root, file } = yield* fixture;
    const write = ([s, t, view]: readonly [string, string, string]) =>
      fs.writeFileString(
        file,
        viewTables(s, t) + "CREATE MATERIALIZED VIEW v " + view,
      );
    yield* write(old);
    yield* generate(root, "init", {});
    yield* write(next);
    const options = { noRename: true, destructive: true };
    expect(
      String(yield* Effect.flip(generate(root, "view", options))),
    ).toContain("v: View transformation changed.");
    // Only a replacement can miss inserts.
    const alone = expected.length === 1;
    const { sql, destructive } = yield* generate(root, "view", {
      ...options,
      destructive: !alone,
      preserve: true,
    });
    expect(sql).toEqual(expected);
    if (alone) expect(destructive).toBe(false);
    expect((yield* generate(root, "noop", {})).path).toBeNull();
  }).pipe(Effect.provide(platform)),
);

const swapped = (a: string, b: string) =>
  ["s", "x", "y"]
    .map((t) => `CREATE TABLE ${t} (id UInt32) ENGINE=MergeTree ORDER BY id;`)
    .join(" ") +
  `CREATE MATERIALIZED VIEW a TO x AS SELECT id FROM ${a}; CREATE MATERIALIZED VIEW b TO y AS SELECT id FROM ${b};`;
const one = (columns: string) =>
  `CREATE TABLE s (id UInt32) ENGINE=MergeTree ORDER BY id; CREATE TABLE t (id UInt32) ENGINE=MergeTree ORDER BY id; CREATE MATERIALIZED VIEW v TO t ${columns}AS SELECT id FROM s;`;
it.live.each<readonly [string, string, string, RegExp]>([
  [
    "queries that would form a cycle in between",
    swapped("s", "x"),
    swapped("y", "s"),
    /^DROP VIEW a;/,
  ],
  ["a type that it no longer declares", one("(id UInt64) "), one(""), /^DROP/],
])("replaces a view for %s", ([, old, next, expected]) =>
  Effect.gen(function* () {
    const { fs, root, file } = yield* fixture;
    yield* fs.writeFileString(file, old);
    yield* generate(root, "init", {});
    yield* fs.writeFileString(file, next);
    expect(
      String(yield* Effect.flip(generate(root, "view", { preserve: true }))),
    ).toContain("--allow-destructive");
    const { sql } = yield* generate(root, "view", {
      preserve: true,
      destructive: true,
    });
    expect(sql[0]).toMatch(expected);
    expect((yield* generate(root, "noop", {})).path).toBeNull();
  }).pipe(Effect.provide(platform)),
);

it.live("asks about a rename once when it tries several plans", () =>
  Effect.gen(function* () {
    const { fs, root, file } = yield* fixture;
    const write = (x: string) =>
      fs.writeFileString(
        file,
        viewTables(`, ${x} UInt32`, "") +
          `CREATE MATERIALIZED VIEW v TO t AS SELECT id, sum(${x}) AS n FROM s GROUP BY id`,
      );
    yield* write("x");
    yield* generate(root, "init", {});
    yield* write("y");
    const asked: string[] = [];
    const { sql } = yield* generate(root, "view", {
      preserve: true,
      destructive: true,
      chooseRename: (column) =>
        Effect.sync(() => {
          asked.push(column);
          return "y";
        }),
    });
    expect(asked).toEqual(["s.x"]);
    expect(sql).toContain("ALTER TABLE s RENAME COLUMN x TO y;");
    expect(sql[0]).toBe("DROP VIEW v;");
  }).pipe(Effect.provide(platform)),
);

it.live("a warm DDL snapshot cannot hide an invalid seed", () =>
  Effect.gen(function* () {
    const { root } = yield* fixture;
    yield* generate(root, "initial", {});
    const history = yield* load(root);
    yield* reconstruct(history, root);
    const seed = {
      kind: "insert" as const,
      literalSeed: true,
      path: "seed.sql",
      digest: "test",
      target: "events",
      sql: "INSERT INTO events (missing) VALUES (1)",
    };
    const failure = yield* Effect.flip(
      reconstructChecked([...history, seed], root),
    );
    expect(failure).toMatchObject({ path: "seed.sql" });
  }).pipe(Effect.provide(platform)),
);

const plain = (name: string, columns = "id UInt32") =>
  `CREATE TABLE ${name} (${columns}) ENGINE=MergeTree ORDER BY id`;
const scheduled = (to = "t", query = "id FROM s", every = "1 DAY") =>
  `CREATE MATERIALIZED VIEW v REFRESH EVERY ${every} TO ${to} AS SELECT ${query}`;
const dropped = "DROP VIEW v;";
// Matches without the columns that ClickHouse writes.
const createdView = (to: string, query = "") =>
  expect.stringMatching(
    new RegExp(
      `^CREATE MATERIALIZED VIEW v REFRESH EVERY 1 DAY TO ${to}\\b[^]* EMPTY AS SELECT[^]*${query}`,
    ),
  );
const deletes = "each refresh deletes all rows in";
it.live.each<{
  name: string;
  before?: string[];
  after: string[];
  options?: Parameters<typeof generate>[2];
  sql: unknown[];
  risk?: string;
  // Refused without this option.
  needs?: "destructive" | "preserve" | "dropView";
}>([
  {
    name: "created with its table",
    before: [plain("s")],
    after: [plain("s"), plain("t"), scheduled()],
    sql: [expect.stringContaining("CREATE TABLE t"), createdView("t")],
    risk: "Remove EMPTY to also run it at once.",
  },
  {
    name: "created on an existing table",
    before: [plain("s"), plain("t")],
    after: [plain("s"), plain("t"), scheduled()],
    options: { destructive: true },
    needs: "destructive",
    sql: [createdView("t")],
    risk: deletes + " t",
  },
  {
    name: "with a new query and schedule",
    after: [
      plain("s"),
      plain("t"),
      scheduled("t", "id + 1 AS id FROM s", "2 DAY"),
    ],
    sql: [
      "ALTER TABLE v MODIFY REFRESH EVERY 2 DAY;",
      expect.stringMatching(/^ALTER TABLE v MODIFY QUERY SELECT/),
    ],
    risk: "the next refresh replaces the rows using the new query",
  },
  {
    name: "unchanged beside a change to its table",
    after: [plain("s"), plain("t", "id UInt32, n UInt8"), scheduled()],
    options: { destructive: true },
    needs: "destructive",
    sql: [dropped, "ALTER TABLE t ADD COLUMN n UInt8;", createdView("t")],
    risk: "dropped and created again",
  },
  {
    name: "with a new query beside a change to its table",
    after: [
      plain("s"),
      plain("t", "id UInt32, n UInt8"),
      scheduled("t", "id, toUInt8(5) AS n FROM s"),
    ],
    options: { destructive: true },
    sql: [
      dropped,
      "ALTER TABLE t ADD COLUMN n UInt8;",
      createdView("t", "AS n"),
    ],
  },
  {
    name: "beside a change to the table that it reads",
    after: [plain("s", "id UInt32, n UInt8"), plain("t"), scheduled()],
    sql: ["ALTER TABLE s ADD COLUMN n UInt8;"],
  },
  {
    name: "with another table",
    after: [plain("s"), plain("t"), plain("u"), scheduled("u")],
    options: { destructive: true },
    sql: [dropped, expect.stringContaining("CREATE TABLE u"), createdView("u")],
  },
  {
    name: "with a renamed table",
    after: [plain("s"), plain("u"), scheduled("u")],
    options: { destructive: true, renameTable: ["t=u"] },
    sql: [dropped, "RENAME TABLE t TO u;", createdView("u")],
    risk: deletes + " u",
  },
  {
    name: "with APPEND added",
    after: [
      plain("s"),
      plain("t"),
      scheduled("APPEND TO t").replace("TO APPEND", "APPEND"),
    ],
    options: { destructive: true, preserve: true },
    needs: "preserve",
    sql: [dropped, expect.stringContaining("APPEND TO t")],
    risk: "Existing rows remain",
  },
  {
    name: "with APPEND removed",
    before: [
      plain("s"),
      plain("t"),
      scheduled("APPEND TO t").replace("TO APPEND", "APPEND"),
    ],
    after: [plain("s"), plain("t"), scheduled()],
    options: { destructive: true },
    needs: "destructive",
    sql: [dropped, createdView("t")],
    risk: deletes + " t",
  },
  {
    name: "in place of an incremental view",
    before: [
      plain("s"),
      plain("t"),
      "CREATE MATERIALIZED VIEW v TO t AS SELECT id FROM s",
    ],
    after: [plain("s"), plain("t"), scheduled()],
    options: { destructive: true },
    sql: [dropped, createdView("t")],
    risk: deletes + " t",
  },
  {
    name: "that becomes incremental",
    after: [
      plain("s"),
      plain("t"),
      "CREATE MATERIALIZED VIEW v TO t AS SELECT id FROM s",
    ],
    options: { destructive: true, preserve: true },
    needs: "preserve",
    sql: [dropped, expect.stringMatching(/^CREATE MATERIALIZED VIEW v TO t\b/)],
    risk: "requires paused ingestion",
  },
  {
    name: "removed with its table",
    after: [plain("s")],
    options: { destructive: true, dropView: ["v"], dropTable: ["t"] },
    needs: "dropView",
    sql: [dropped, "DROP TABLE t;"],
    risk: "keeps the rows of the last refresh",
  },
])("generates a view that replaces its table $name", (scenario) =>
  Effect.gen(function* () {
    const { root, fs, file } = yield* fixture;
    const { before, after, options = {}, sql, risk, needs } = scenario;
    const write = (next: readonly string[]) =>
      fs.writeFileString(file, next.join(";\n"));
    yield* write(before ?? [plain("s"), plain("t"), scheduled()]);
    yield* generate(root, "initial", {});
    yield* write(after);
    if (needs)
      yield* Effect.flip(
        generate(root, "refused", { ...options, [needs]: undefined }),
      );
    const result = yield* generate(root, "change", options);
    expect(result.sql).toEqual(sql);
    expect(result.destructive).toBe(!!options.destructive);
    if (risk) expect(result.risks.join("\n")).toContain(risk);
    expect((yield* generate(root, "noop", {})).path).toBeNull();
  }).pipe(Effect.provide(platform)),
);

it.live("reverts changes to a view that replaces its table", () =>
  Effect.gen(function* () {
    const { root, fs, file } = yield* fixture;
    const initial = [plain("s"), plain("t"), scheduled()];
    yield* fs.writeFileString(file, initial.join(";\n"));
    yield* generate(root, "initial", {});
    yield* fs.writeFileString(
      file,
      [
        plain("s"),
        plain("t", "id UInt32, n UInt8"),
        scheduled("t", "id, toUInt8(5) AS n FROM s"),
      ].join(";\n"),
    );
    const { path } = yield* generate(root, "change", { destructive: true });
    const name = path!.split("/").findLast((part) => part.endsWith("_change"))!;
    const { sql } = yield* generate(root, name, { destructive: true }, true);
    expect(sql).toEqual([
      dropped,
      "ALTER TABLE t DROP COLUMN n;",
      createdView("t"),
    ]);
    yield* fs.writeFileString(file, initial.join(";\n"));
    expect((yield* generate(root, "noop", {})).path).toBeNull();
  }).pipe(Effect.provide(platform)),
);
