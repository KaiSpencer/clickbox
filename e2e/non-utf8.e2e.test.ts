import { Effect, Schema } from "effect";
import { expect } from "@effect/vitest";
import { Database, type DatabaseShape } from "@clickbox/core";
import { DefinitionText, definitionText } from "@clickbox/core/exact";
import { join } from "node:path";
import { clickbox, clickboxJson } from "./fixtures.ts";
import { database, emptyProject, serverTests } from "./server.ts";

// The server prints a byte that is not UTF-8 as it is. Text cannot hold it, so
// every command must read the definition in another way.
const table = (byte: string) =>
  `CREATE TABLE events (id UInt32, c String DEFAULT '\\x${byte}' COMMENT '\\x${byte}') ENGINE = MergeTree ORDER BY id COMMENT '\\x${byte}'`;
const totals = "CREATE TABLE totals (id UInt32) ENGINE = MergeTree ORDER BY id";
const raw =
  "CREATE TABLE raw (id UInt32, c String) ENGINE = MergeTree ORDER BY id";
const view = (byte: string) =>
  `CREATE MATERIALIZED VIEW totals_mv TO totals AS SELECT id FROM raw WHERE c = '\\x${byte}'`;
const bytes =
  "SELECT hex(default_expression) AS value, hex(comment) AS comment FROM system.columns WHERE database = currentDatabase() AND table = 'events' AND name = 'c'";
const printed = (byte: string) => [{ value: `27${byte}27`, comment: byte }];

const engine = "ENGINE = MergeTree ORDER BY id";
const of = (columns: string, tail = engine) => [
  `CREATE TABLE t (id UInt8, ${columns}) ${tail}`,
];
const source = `CREATE TABLE s (id UInt8, c String) ${engine}`;
// Every place that can hold such a byte, and every neighbour that could change
// what `\xFF` means after it is written in its place.
const written: Record<string, readonly string[]> = {
  "defaults and comments": of(
    "c String DEFAULT '\\xFF' COMMENT '\\xFF'",
    engine + " COMMENT '\\xFF'",
  ),
  "names in backquotes": of(
    "`a\\xFFb` String, `c\\`\\\\\\xC3` String ALIAS `a\\xFFb`",
  ),
  "a name in double quotes": of('"a\\xFF" String'),
  "backslashes before it": of(
    "c String DEFAULT '\\\\\\xFF', d String DEFAULT '\\\\\\\\\\xFF', e String DEFAULT '\\\\xFF\\xFF'",
  ),
  "quotes around it": of(
    "c String DEFAULT '\\'\\xFF\\'', d String DEFAULT '\"\\xFF`'",
  ),
  "characters around it": of(
    "c String DEFAULT 'é\\xFFé🎲\\x80🎲', d String DEFAULT '\\xC3\\xC3\\xA9\\xE2\\x82é'",
  ),
  "a character that is cut off": of(
    "c String DEFAULT 'a\\xC3', d String DEFAULT 'a\\xF0\\x9F\\x8E'",
  ),
  "zero bytes, digits and controls": of(
    "c String DEFAULT '\\0\\xFF\\0', d String DEFAULT '\\xFF0\\xFFAB', e String DEFAULT '\\n\\xFF\\t\\x01\\x7F'",
  ),
  "sequences that are not valid": of(
    "c String DEFAULT '\\xC0\\x80 \\xED\\xA0\\x80 \\xF4\\x90\\x80\\x80 \\xF8'",
  ),
  types: of(
    "e Enum8('\\xFF' = 1, '\\xFE' = 2), n Nullable(Enum16('\\'\\xC3' = 1)), a Array(Tuple(`x\\xFF` UInt8)), c String DEFAULT CAST('\\xFF', 'Enum8(\\'\\xFF\\' = 1)')",
  ),
  "arrays, tuples and maps": of(
    "a Array(String) DEFAULT ['\\xFF', 'é'], m Map(String, String) DEFAULT map('\\xFE', '\\xFF'), t Tuple(String, String) DEFAULT ('\\xFF', '\\'')",
  ),
  "a TTL": of(
    "d DateTime, c String TTL d + toIntervalDay(length('\\xFF'))",
    engine + " TTL d + toIntervalDay(1) DELETE WHERE c = '\\xFF'",
  ),
  "an index, a projection and a constraint": of(
    "c String, INDEX `i\\xFF` (c = '\\xFF') TYPE set(0), PROJECTION `p\\xFF` (SELECT id, c = '\\xFF' ORDER BY id), CONSTRAINT `k\\xFF` CHECK c != '\\xFF'",
  ),
  "keys and settings": of(
    "c String",
    "ENGINE = MergeTree PARTITION BY c = '\\xFE' ORDER BY (c = '\\xFF', id) SETTINGS merge_workload = '\\xFF'",
  ),
  "a materialized view": [
    source,
    `CREATE TABLE o (id UInt8) ${engine}`,
    "CREATE MATERIALIZED VIEW t TO o AS WITH '\\xFF' AS `w\\xFF` SELECT id FROM s WHERE c = `w\\xFF` OR c LIKE '%\\\\%\\xFF' COMMENT '\\xFE'",
  ],
  "a view": [
    source,
    "CREATE VIEW t AS SELECT id, c AS `n\\xFF` FROM s WHERE match(c, '\\xFF\\\\d') SETTINGS log_comment = '\\xFF'",
  ],
};
// These must stay as they are, also if they look like such a byte.
const valid: Record<string, readonly string[]> = {
  "a heredoc": of("c String DEFAULT $$\\xFF'$$"),
  "a real backslash": of("c String DEFAULT '\\\\xFF' COMMENT '\\\\\\\\xFE'"),
  "a real U+FFFD": of("c String DEFAULT '\uFFFD' COMMENT '\\xEF\\xBF\\xBD'"),
  "a name that starts with a zero byte": of("`\\0FF` String"),
  "other characters": of(
    "`é` String DEFAULT '\uFEFF é \uE080 \u{10FFFF}' COMMENT '\\0'",
  ),
};
const stored = `SELECT hex(create_table_query) AS sql, create_table_query AS text, ${definitionText("create_table_query")} AS definition,
  (SELECT groupArray((hex(name), hex(type), hex(default_expression), hex(comment))) FROM system.columns WHERE database = currentDatabase() AND table = 't') AS columns,
  (SELECT groupArray((name, ${definitionText("name")})) FROM system.columns WHERE database = currentDatabase() AND table = 't') AS names
  FROM system.tables WHERE database = currentDatabase() AND name = 't'`;
const storedRow = Schema.decodeUnknownEffect(
  Schema.Tuple([
    Schema.Struct({
      sql: Schema.String,
      text: Schema.String,
      definition: DefinitionText,
      columns: Schema.Unknown,
      names: Schema.Array(Schema.Tuple([Schema.String, DefinitionText])),
    }),
  ]),
);
const roundTrips = Effect.fnUntraced(function* (db: DatabaseShape) {
  for (const [name, statements] of Object.entries({ ...written, ...valid })) {
    for (const sql of statements) yield* db.command(sql);
    const read = Effect.map(
      Effect.flatMap(db.rows(stored), storedRow),
      ([row]) => row,
    );
    const before = yield* read;
    if (name in valid) {
      expect(before.definition, name).toBe(before.text);
      for (const [text, read] of before.names) expect(read, name).toBe(text);
    } else expect(before.definition, name).toMatch(/\\x[89A-F]/);
    yield* db.command("DROP TABLE t SYNC");
    yield* db.command(before.definition);
    expect(yield* read, name).toEqual(before);
    for (const table of ["t", "s", "o"])
      yield* db.command(`DROP TABLE IF EXISTS ${table} SYNC`);
  }
});

serverTests("Definitions with bytes that are not UTF-8", (it) => {
  it.effect("create the same bytes again on the server", () =>
    Effect.gen(function* () {
      const { db } = yield* database;
      yield* Effect.flatMap(Database, roundTrips).pipe(Effect.provide(db));
    }),
  );
  it.effect("create the same bytes again in the embedded engine", () =>
    Effect.flatMap(Database, roundTrips).pipe(Effect.provide(Database.chdb)),
  );
  it.effect(
    "are generated, applied, compared, accepted, restored and pushed",
    () =>
      Effect.gen(function* () {
        const { exec, file, rows, command } = yield* emptyProject;
        const save = (byte: string) =>
          Effect.all([
            file("schema/events.sql", table(byte)),
            file("schema/raw.sql", raw),
            file("schema/totals.sql", totals),
            file("schema/view.sql", view("FF")),
          ]);
        yield* save("FF");
        yield* exec(["migrate", "generate", "initial"]);
        yield* exec(["migrate", "apply"]);
        expect(yield* rows(bytes)).toEqual(printed("FF"));
        yield* command("INSERT INTO raw VALUES (1, '\\xFF'), (2, '\\xFE')");
        expect(yield* rows("SELECT id FROM totals")).toEqual([{ id: 1 }]);
        expect(yield* exec(["schema", "diff"])).toEqual({ changes: [] });

        yield* save("FE");
        yield* exec(["migrate", "generate", "next"]);
        const { token } = yield* exec(["migrate", "plan"]);
        yield* exec(["migrate", "apply", "--confirm", token]);
        expect(yield* rows(bytes)).toEqual(printed("FE"));
        expect(yield* exec(["schema", "diff"])).toEqual({ changes: [] });

        const change = (byte: string) =>
          command(
            `ALTER TABLE events MODIFY COLUMN c String DEFAULT '\\x${byte}'`,
          );
        const value = Effect.map(rows(bytes), (found) => found[0]);
        const confirmed = Effect.fnUntraced(function* (action: string) {
          const { confirmation } = yield* exec(["schema", action]);
          yield* exec(["schema", action, "--confirm", confirmation]);
          return yield* value;
        });
        yield* change("FD");
        yield* exec(["schema", "diff"], /events/);
        expect(yield* confirmed("restore")).toEqual(printed("FE")[0]);
        expect(yield* exec(["schema", "diff"])).toEqual({ changes: [] });
        yield* change("FC");
        expect(yield* confirmed("accept")).toMatchObject({ value: "27FC27" });
        expect(yield* exec(["schema", "diff"])).toEqual({ changes: [] });
        yield* save("FB");
        expect(yield* confirmed("push")).toMatchObject({ value: "27FB27" });
        yield* exec(["schema", "diff"], /events/);
      }),
    120_000,
  );

  it.effect("stop every command in a file until it is repaired", () =>
    Effect.gen(function* () {
      const { exec, addMigration, migrations, fs } = yield* emptyProject;
      // Earlier versions ran this text for a file with the byte itself.
      const files = [];
      for (const name of ["t", "u"]) {
        const directory = yield* addMigration(
          name,
          `CREATE TABLE ${name} (id UInt8, c String DEFAULT '\uFFFD') ${engine}`,
        );
        files.push(join(migrations, directory, "migration.sql"));
      }
      yield* exec(["migrate", "apply"]);
      const applied = yield* exec(["migrate", "status"]);
      const texts = yield* Effect.forEach(files, (file) =>
        fs.readFileString(file),
      );
      for (const [i, file] of files.entries())
        yield* fs.writeFile(
          file,
          Buffer.from(texts[i]!.replace("\uFFFD", "\xff"), "latin1"),
        );
      for (const command of ["status", "plan", "check", "apply"])
        yield* exec(
          ["migrate", command],
          /migrations\/\d+_t\/migration\.sql: The byte 0xFF .* wrong in migrations\/\d+_u\/migration\.sql \(0xFF /,
        );
      for (const file of files)
        yield* fs.writeFileString(
          file,
          Buffer.from(yield* fs.readFile(file)).toString("utf8"),
        );
      expect(yield* exec(["migrate", "status"])).toEqual(applied);
      expect(yield* exec(["migrate", "plan"])).toMatchObject({ pending: [] });
    }),
  );

  it.effect("differ from a real U+FFFD in the inferred type of a view", () =>
    Effect.gen(function* () {
      const { exec, addMigration, command } = yield* emptyProject;
      const enumOf = (name: string) => `Enum8('${name}' = 1)`;
      const query = "AS SELECT e FROM s";
      yield* addMigration(
        "initial",
        `CREATE TABLE s (e ${enumOf("\\xFF")}) ENGINE = MergeTree ORDER BY e;
         CREATE TABLE d (e String) ENGINE = MergeTree ORDER BY e;
         CREATE MATERIALIZED VIEW mv TO d ${query}`,
      );
      yield* exec(["migrate", "apply"]);
      expect(yield* exec(["schema", "diff"])).toEqual({ changes: [] });
      yield* command("DROP VIEW mv SYNC");
      yield* command(
        `CREATE MATERIALIZED VIEW mv TO d (e ${enumOf("\uFFFD")}) ${query}`,
      );
      yield* exec(["schema", "diff"], /mv/);
    }),
  );

  it.effect(
    "stay in ordinary views",
    () =>
      Effect.gen(function* () {
        const { exec, addMigration, file, rows, command } = yield* emptyProject;
        const type = "Enum8('\\xFF' = 1)";
        const source = `CREATE TABLE s (id UInt8, e ${type}, \`a\\xFF\` String) ENGINE = MergeTree ORDER BY id`;
        const names = "CREATE VIEW names AS SELECT * FROM s";
        const view = (byte: string) =>
          `CREATE VIEW v AS SELECT e, \`a\\xFF\`, '\\x${byte}' AS \`b\\xFF\`, 1 AS \`b\\xFE\` FROM s`;
        // The target has none of these, so it judges the last one by stand-ins.
        yield* addMigration(
          "initial",
          [
            source,
            names,
            view("FF"),
            `CREATE VIEW declared (e ${type}, \`a\\xFF\` String) AS SELECT e, \`a\\xFF\` FROM names`,
          ].join(";\n"),
        );
        const planned = yield* exec(["migrate", "plan"]);
        expect(JSON.stringify(planned)).not.toContain("cannot tell");
        yield* exec(["migrate", "apply"]);
        expect(yield* exec(["schema", "diff"])).toEqual({ changes: [] });

        const value = Effect.map(
          rows(
            "SELECT extract(hex(as_select), '27(F.)27') AS byte FROM system.tables WHERE database = currentDatabase() AND name = 'v'",
          ),
          (found) => (found as { byte: string }[])[0]!.byte,
        );
        const confirmed = Effect.fnUntraced(function* (action: string) {
          const { confirmation } = yield* exec(["schema", action]);
          yield* exec(["schema", action, "--confirm", confirmation]);
          return yield* value;
        });
        const change = (byte: string) =>
          command(view(byte).replace("CREATE", "CREATE OR REPLACE"));
        yield* change("FE");
        yield* exec(["schema", "diff"], /"v"/);
        expect(yield* confirmed("restore")).toBe("FF");
        yield* change("FD");
        expect(yield* confirmed("accept")).toBe("FD");
        expect(yield* exec(["schema", "diff"])).toEqual({ changes: [] });
        yield* file(
          "schema/all.sql",
          [
            source,
            names,
            view("FB"),
            `CREATE VIEW declared (e ${type}, \`a\\xFF\` String) AS SELECT e, \`a\\xFF\` FROM names`,
          ].join(";\n"),
        );
        expect(yield* confirmed("push")).toBe("FB");
      }),
    120_000,
  );

  it.effect(
    "are adopted and pulled",
    () =>
      Effect.gen(function* () {
        const live = yield* emptyProject;
        for (const sql of [table("FF"), raw, totals, view("FF")])
          yield* live.command(sql);
        const other = yield* emptyProject;
        yield* other.exec(["migrate", "init"]);
        yield* clickboxJson(
          [
            "schema",
            "pull",
            "--external",
            "--table",
            "events",
            other.migrations,
          ],
          live.url,
          undefined,
          other.cwd,
        );
        const pulled = yield* other.fs.readDirectory(
          join(other.dir, "external"),
        );
        expect(
          yield* other.fs.readFileString(
            join(other.dir, "external", pulled[0]!),
          ),
        ).toContain("DEFAULT '\\xFF' COMMENT '\\xFF'");

        yield* live.fs.remove(join(live.dir, "schema"), { recursive: true });
        yield* live.exec(["migrate", "adopt"]);
        yield* live.exec(["migrate", "adopt", "--apply"]);
        expect(yield* live.exec(["schema", "diff"])).toEqual({ changes: [] });
        // The baseline creates the same definitions somewhere else.
        yield* clickboxJson(
          ["migrate", "apply", live.migrations],
          other.url,
          undefined,
          live.cwd,
        );
        expect(yield* other.rows(bytes)).toEqual(printed("FF"));
      }),
    120_000,
  );

  it.effect("keep LowCardinality in the types that a view returns", () =>
    Effect.gen(function* () {
      const { exec, file, addMigration } = yield* emptyProject;
      const low = "LowCardinality(String)";
      const columns = [
        `\`a�\` ${low}`,
        `\`a\\xFF\` LowCardinality(Nullable(String))`,
        `\`b\\xFE\` ${low}`,
        `m Map(${low}, Enum8('�' = 1, 'it\\'s\\xFF)' = 2))`,
        `t Tuple(\`x\\xFF\` ${low}, \`y �\` Tuple(z Array(${low})))`,
      ];
      const table = `CREATE TABLE s (id UInt8, ${columns.join(", ")}) ENGINE = MergeTree ORDER BY id`;
      const names = "`a�`, `a\\xFF`, `b\\xFE`, m, t";
      yield* file(
        "schema/all.sql",
        [
          table,
          `CREATE VIEW v AS SELECT id, ${names} FROM s`,
          `CREATE VIEW w (${columns.join(", ")}) AS SELECT ${names} FROM v`,
        ].join(";\n"),
      );
      yield* exec(["migrate", "generate", "initial"]);
      expect(JSON.stringify(yield* exec(["migrate", "plan"]))).not.toContain(
        "cannot tell",
      );
      yield* exec(["migrate", "apply"]);
      expect(yield* exec(["schema", "diff"])).toEqual({ changes: [] });
      // Without LowCardinality it is another type.
      yield* addMigration(
        "wrong",
        "CREATE VIEW x (`b\\xFE` String) AS SELECT `b\\xFE` FROM s",
      );
      yield* exec(
        ["migrate", "plan"],
        /has b\\\\xFE as String, but its query returns LowCardinality/,
      );
    }),
  );

  it.effect("tell the columns of a backfill apart", () =>
    Effect.gen(function* () {
      const { exec, addMigration, command, rows, fs, dir } =
        yield* emptyProject;
      yield* addMigration(
        "initial",
        `CREATE TABLE src (id UInt32, \`v\\xFF\` UInt32, \`v�\` UInt32) ENGINE = MergeTree ORDER BY id;
         CREATE TABLE dst (id UInt32, \`n\\xFE\` UInt64, m UInt32) ENGINE = MergeTree ORDER BY id`,
      );
      yield* exec(["migrate", "apply"]);
      yield* command("INSERT INTO src VALUES (1, 5, 1000), (1, 6, 2000)");
      yield* addMigration(
        "view",
        "CREATE MATERIALIZED VIEW mv TO dst AS SELECT id, sum(`v\\xFF`) AS `n\\xFE`, max(`v�`) AS m FROM src GROUP BY id",
      );
      yield* exec(["migrate", "apply"]);
      yield* exec(
        "backfill create job --view mv --from 0 --to 10 --batch-size 10".split(
          " ",
        ),
      );
      const sql = yield* fs.readFileString(
        join(dir, "backfills/job/backfill.sql"),
      );
      expect(sql).toContain("(id, `n\\xFE`, m)");
      expect(sql).toContain("sum(`v\\xFF`)");
      expect(
        yield* exec(["backfill", "run", "job", "--ingestion-paused"]),
      ).toMatchObject({ state: "verified" });
      expect(
        yield* rows("SELECT toUInt32(`n\\xFE`) AS sum, m AS max FROM dst"),
      ).toEqual([{ sum: 11, max: 2000 }]);
      // A range is checked by the name of its column.
      yield* addMigration(
        "ranged",
        `CREATE TABLE dst2 (\`v\\xFF\` UInt32, n UInt64) ENGINE = MergeTree ORDER BY \`v\\xFF\`;
         CREATE MATERIALIZED VIEW mv2 TO dst2 AS SELECT \`v\\xFF\`, count() AS n FROM src GROUP BY \`v\\xFF\``,
      );
      yield* exec(["migrate", "apply"]);
      yield* exec(
        "backfill create job2 --view mv2 --from 0 --to 10 --batch-size 10".split(
          " ",
        ),
        /Cannot split batches by v\\\\xFF, because SQL needs quotes/,
      );
    }),
  );

  it.effect("drop two names that look the same, in either order", () =>
    Effect.gen(function* () {
      const p = yield* emptyProject;
      const names = ["`x\\xFF`", "`x�`"];
      const body = {
        INDEX: "id TYPE minmax",
        PROJECTION: "(SELECT id ORDER BY id)",
      };
      const kinds = ["INDEX", "PROJECTION"] as const;
      const parts = kinds.flatMap((kind) =>
        names.map((name) => `, ${kind} ${name} ${body[kind]}`),
      );
      const save = (columns: string) =>
        p.file(
          "schema/events.sql",
          `CREATE TABLE events (id UInt8${columns}) ENGINE = MergeTree ORDER BY id`,
        );
      const apply = Effect.gen(function* () {
        const { confirmation } = yield* p.exec(["migrate", "plan"]);
        yield* p.exec([
          "migrate",
          "apply",
          ...(confirmation ? ["--confirm", confirmation] : []),
        ]);
        expect(yield* p.exec(["schema", "diff"])).toEqual({ changes: [] });
      });
      const left = p.rows(
        `SELECT hex(name) AS name FROM system.data_skipping_indices WHERE database = currentDatabase() AND table = 'events'
         UNION ALL SELECT hex(name) FROM system.projections WHERE database = currentDatabase() AND table = 'events'`,
      );
      yield* save("");
      yield* p.exec(["migrate", "generate", "initial"]);
      yield* save(parts.join(""));
      yield* p.exec(["migrate", "generate", "both"]);
      yield* apply;
      expect(yield* left).toHaveLength(4);
      yield* save("");
      yield* p.exec(["migrate", "generate", "neither"]);
      yield* apply;
      expect(yield* left).toEqual([]);
      for (const order of [names, names.toReversed()]) {
        const all = (
          action: string,
          end: (kind: "INDEX" | "PROJECTION") => string,
        ) =>
          kinds
            .flatMap((kind) =>
              order.map(
                (name) =>
                  `ALTER TABLE events ${action.replace("IF", kind + " IF")} ${name}${end(kind)}`,
              ),
            )
            .join(";\n");
        yield* p.addMigration(
          "add",
          all("ADD IF NOT EXISTS", (kind) => " " + body[kind]),
        );
        yield* apply;
        expect(yield* left).toHaveLength(4);
        yield* p.addMigration(
          "drop",
          all("DROP IF EXISTS", () => ""),
        );
        yield* apply;
        expect(yield* left).toEqual([]);
      }
    }),
  );

  it.effect("are shown as \\xFF in messages", () =>
    Effect.gen(function* () {
      const { exec, file, addMigration, command, migrations, url, cwd } =
        yield* emptyProject;
      const save = (columns: string) =>
        file(
          "schema/events.sql",
          `CREATE TABLE events (id UInt8${columns}) ENGINE = MergeTree ORDER BY id`,
        );
      const projection = "PROJECTION `p\\xFF` (SELECT id ORDER BY id)";
      yield* save(", `a\\xFF` String, " + projection);
      yield* exec(["migrate", "generate", "initial"]);
      yield* exec(["migrate", "apply"]);
      yield* command("INSERT INTO events (id) VALUES (1)");
      yield* save(", " + projection);
      yield* exec(["migrate", "generate", "drop"], /events\.a\\\\xFF/);
      yield* save(", `a\\xFF` String");
      yield* exec(["migrate", "generate", "without"]);
      yield* exec(["migrate", "apply"]);
      yield* addMigration("again", `ALTER TABLE events ADD ${projection}`);
      const plan = JSON.stringify(yield* exec(["migrate", "plan"]));
      expect(plan).toContain("MATERIALIZE PROJECTION `p\\\\xFF`");
      expect(plan).toContain("CLEAR PROJECTION `p\\\\xFF`");
      expect(plan).not.toMatch(/\\udc|[\uDC80-\uDCFF]/i);
      const text = yield* clickbox(["migrate", "plan", migrations], url, cwd);
      expect(text.stdout).toContain("CLEAR PROJECTION `p\\xFF`");
    }),
  );

  // Each state is what version 0.8.0 left. It recorded another character than
  // the server had, or created it. The steps are those in the changelog.
  const repair = Effect.gen(function* () {
    const p = yield* emptyProject;
    const save = (clause: string) =>
      p.file(
        "schema/events.sql",
        `CREATE TABLE events (id UInt8, c String ${clause}) ENGINE = MergeTree ORDER BY id`,
      );
    const start = Effect.fnUntraced(function* (clause: string) {
      yield* save(clause);
      yield* p.exec(["migrate", "generate", "initial"]);
      yield* p.exec(["migrate", "apply"]);
    });
    const clean = Effect.gen(function* () {
      expect(yield* p.exec(["schema", "diff"])).toEqual({ changes: [] });
      expect(yield* p.exec(["migrate", "generate", "fix_bytes"])).toMatchObject(
        { path: null },
      );
      expect(yield* p.exec(["migrate", "status"])).toMatchObject({
        pending: 0,
      });
    });
    const written = Effect.map(
      p.rows(
        "SELECT hex(create_table_query) AS sql FROM system.tables WHERE database = currentDatabase() AND name = 'events'",
      ),
      (found) => (found as { sql: string }[])[0]!.sql,
    );
    return { ...p, save, start, clean, written };
  });
  it.effect("are repaired in a table that a migration created", () =>
    Effect.gen(function* () {
      const p = yield* repair;
      yield* p.start("DEFAULT '�'");
      yield* p.save("DEFAULT '\\xFF'");
      expect(yield* p.exec(["schema", "diff"])).toEqual({ changes: [] });
      yield* p.exec(["migrate", "generate", "fix_bytes"]);
      yield* p.exec([
        "migrate",
        "apply",
        "--confirm",
        (yield* p.exec(["migrate", "plan"])).confirmation,
      ]);
      expect(yield* p.written).toContain("27FF27");
      yield* p.clean;
    }),
  );
  it.effect("are repaired in a table that was adopted", () =>
    Effect.gen(function* () {
      const p = yield* repair;
      yield* p.start("DEFAULT '�'");
      yield* p.command(
        "ALTER TABLE events MODIFY COLUMN c String DEFAULT '\\xFF'",
      );
      const before = yield* p.written;
      yield* p.save("DEFAULT '\\xFF'");
      yield* p.exec(
        ["schema", "diff"],
        /"before":"[^"]*DEFAULT '�'.*"after":"[^"]*DEFAULT '\\\\xFF'/,
      );
      const { confirmation } = yield* p.exec(["schema", "accept"]);
      yield* p.exec(["schema", "accept", "--confirm", confirmation]);
      expect(yield* p.written).toBe(before);
      yield* p.clean;
    }),
  );
  it.effect("are repaired by a new baseline where accept refuses", () =>
    Effect.gen(function* () {
      const p = yield* repair;
      yield* p.start(", CONSTRAINT k CHECK c != '�'");
      yield* p.command("ALTER TABLE events DROP CONSTRAINT k");
      yield* p.command(
        "ALTER TABLE events ADD CONSTRAINT k CHECK c != '\\xFF'",
      );
      const before = yield* p.written;
      yield* p.exec(["schema", "accept"], /cannot change these clauses/);
      for (const name of ["schema", "migrations"])
        yield* p.fs.rename(join(p.dir, name), join(p.dir, "old-" + name));
      const journal = p.journal + "_exact";
      yield* p.fs.writeFileString(
        join(p.dir, "clickbox.config.ts"),
        `export default { journal: ${JSON.stringify(journal)} };\n`,
      );
      yield* Effect.addFinalizer(() =>
        p.command(`DROP TABLE IF EXISTS ${journal}`).pipe(Effect.ignore),
      );
      yield* p.exec(["migrate", "adopt"]);
      yield* p.exec(["migrate", "adopt", "--apply"]);
      expect(yield* p.written).toBe(before);
      yield* p.clean;
    }),
  );
  it.effect("are repaired in external/ by another pull", () =>
    Effect.gen(function* () {
      const { exec, command, fs, dir, addMigration } = yield* emptyProject;
      yield* command(
        "CREATE TABLE outside (id UInt8, c String DEFAULT '\\xFF') ENGINE = MergeTree ORDER BY id",
      );
      yield* exec(["migrate", "init"]);
      const pull = ["schema", "pull", "--external", "--table", "outside"];
      yield* exec(pull);
      const [name] = yield* fs.readDirectory(join(dir, "external"));
      const path = join(dir, "external", name!);
      const right = yield* fs.readFileString(path);
      expect(right).toContain("'\\xFF'");
      yield* fs.writeFileString(path, right.replace("\\xFF", "�"));
      yield* addMigration("view", "CREATE VIEW v AS SELECT c FROM outside");
      yield* exec(["migrate", "plan"], /outside/);
      const preview = String(yield* Effect.flip(exec(pull)));
      const [confirm] = /--confirm \w+/.exec(preview)!;
      yield* exec([...pull, ...confirm.split(" ")]);
      expect(yield* fs.readFileString(path)).toBe(right);
      yield* exec(["migrate", "apply"]);
      expect(yield* exec(["schema", "diff"])).toEqual({ changes: [] });
      // As text it could look like the one on the server.
      yield* fs.writeFile(
        path,
        Buffer.from(right.replace("\\xFF", "\xff"), "latin1"),
      );
      yield* exec(pull, /external\/outside\.sql: The byte 0xFF/);
    }),
  );
});
