import { Effect, FileSystem } from "effect";
import { expect } from "@effect/vitest";
import type { ClickHouseClient } from "@clickhouse/client";
import { join } from "node:path";
import { clickboxJson } from "./fixtures.ts";
import {
  createUsers,
  database,
  privateJournal,
  role,
  serverTests,
} from "./server.ts";

// Adoption as an operator runs it: objects created out of band, then
// `migrate adopt`, `migrate adopt --apply` and a replay of the same baseline
// into an empty database. A baseline must reproduce the live schema exactly or
// be refused with the object and the reason.

const rows = <T = Record<string, unknown>>(
  client: ClickHouseClient,
  query: string,
) =>
  Effect.tryPromise(async () =>
    (await client.query({ query, format: "JSONEachRow" })).json<T>(),
  );
const command = (client: ClickHouseClient, query: string) =>
  Effect.tryPromise(() => client.command({ query }));

// Runs the CLI from `cwd`, so a clickbox.config.ts there applies.
const project = (url: string, dir: string, cwd = dir) => {
  const exec = (args: string[], failure?: RegExp | readonly RegExp[]) =>
    clickboxJson([...args, join(dir, "migrations")], url, failure, cwd);
  return exec;
};

// A journal no other test appends to, configured outside the project so tests
// can still assert what adoption wrote there.
const ownJournal = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const journal = yield* privateJournal;
  const cwd = yield* fs.makeTempDirectoryScoped();
  yield* fs.writeFileString(
    join(cwd, "clickbox.config.ts"),
    `export default { journal: ${JSON.stringify(journal)} };\n`,
  );
  return { journal, cwd };
});

// The table with the rows of a view that has no TO table.
const hidden = ".inner_id.uuid";

// Every definition in a database, with its own name and UUIDs masked.
const definitions = (client: ClickHouseClient, name: string) =>
  rows<{ name: string; engine: string; sql: string }>(
    client,
    `SELECT name, engine, create_table_query AS sql FROM system.tables WHERE database='${name}' ORDER BY name`,
  ).pipe(
    Effect.map((all) =>
      all.map((row) => ({
        ...row,
        name: row.name.replace(/^\.inner_id\..*/, hidden),
        sql: row.sql
          .replaceAll(name + ".", "db.")
          .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "uuid"),
      })),
    ),
  );

// Adoption events a journal holds for one database.
const journalRows = (client: ClickHouseClient, journal: string, name: string) =>
  Effect.gen(function* () {
    const [exists] = yield* rows<{ result: number }>(
      client,
      "EXISTS TABLE " + journal,
    );
    if (!exists?.result) return 0;
    const [count] = yield* rows<{ n: number }>(
      client,
      `SELECT toUInt32(count()) AS n FROM ${journal} WHERE database_name='${name}'`,
    );
    return count?.n ?? 0;
  });

type Shape = {
  readonly name: string;
  // CREATE statements for the pre-existing database, in dependency order.
  readonly ddl: readonly string[];
  // A few rows, so adoption is seen to leave data alone.
  readonly seed: readonly string[];
  // Present when Clickbox does not manage the shape: the refusal must name the
  // object and the reason.
  readonly refused?: RegExp;
  // Present when no other database can get the baseline.
  readonly onlyAdopted?: RegExp;
};

const tableOf = (columns: string, tail = "ENGINE = MergeTree ORDER BY id") =>
  `CREATE TABLE t (id UInt32, ${columns}) ${tail}`;
const seedT = ["INSERT INTO t (id) VALUES (1), (2), (3)"];
// The refusal names the object and the clause.
const unsupported = (clause: string) =>
  new RegExp(
    `\\bt: Unsupported deployment SQL\\. Not supported: ${RegExp.escape(clause)}\\. Select only supported objects with --table\\.`,
  );

const shapes: readonly Shape[] = [
  {
    name: "MergeTree with a compound sorting key",
    ddl: [
      "CREATE TABLE t (workspace UInt32, id UInt64, name String) ENGINE = MergeTree ORDER BY (workspace, id)",
    ],
    seed: ["INSERT INTO t VALUES (1, 1, 'a'), (1, 2, 'b'), (2, 1, 'c')"],
  },
  {
    name: "an explicit PRIMARY KEY that prefixes ORDER BY",
    ddl: [
      "CREATE TABLE t (workspace UInt32, id UInt64) ENGINE = MergeTree PRIMARY KEY workspace ORDER BY (workspace, id)",
    ],
    seed: ["INSERT INTO t VALUES (1, 1), (2, 2)"],
  },
  {
    name: "PARTITION BY toYYYYMM",
    ddl: [
      tableOf(
        "day Date",
        "ENGINE = MergeTree PARTITION BY toYYYYMM(day) ORDER BY id",
      ),
    ],
    seed: ["INSERT INTO t VALUES (1, '2026-01-31'), (2, '2026-02-01')"],
  },
  {
    name: "ReplacingMergeTree with a version column",
    ddl: [
      tableOf(
        "version UInt32",
        "ENGINE = ReplacingMergeTree(version) ORDER BY id",
      ),
    ],
    seed: ["INSERT INTO t VALUES (1, 1), (1, 2), (2, 1)"],
  },
  {
    name: "ReplacingMergeTree without a version column",
    ddl: [tableOf("name String", "ENGINE = ReplacingMergeTree ORDER BY id")],
    seed: ["INSERT INTO t VALUES (1, 'a'), (1, 'b')"],
  },
  {
    name: "literal DEFAULT columns",
    ddl: [tableOf("name String DEFAULT 'none', n UInt32 DEFAULT 7")],
    seed: seedT,
  },
  {
    name: "a MATERIALIZED column",
    ddl: [tableOf("doubled UInt64 MATERIALIZED 2")],
    seed: seedT,
  },
  {
    name: "an ALIAS column",
    ddl: [tableOf("two UInt32 ALIAS 2")],
    seed: seedT,
  },
  {
    name: "Nullable, LowCardinality, Array, Map, Tuple and Nested columns",
    ddl: [
      tableOf(
        "note Nullable(String), country LowCardinality(String), tags Array(String), attributes Map(String, UInt64), point Tuple(x UInt32, label String), items Nested(sku String, quantity UInt32)",
      ),
    ],
    seed: [
      "INSERT INTO t VALUES (1, NULL, 'GB', ['a'], {'k': 1}, (1, 'p'), ['s'], [2])",
    ],
  },
  {
    name: "DateTime64 with a time zone",
    ddl: [tableOf("at DateTime64(3, 'Europe/London')")],
    seed: ["INSERT INTO t VALUES (1, '2026-06-01 12:00:00.123')"],
  },
  {
    name: "column CODECs",
    ddl: [
      "CREATE TABLE t (id UInt32 CODEC(Delta, ZSTD(1)), name String CODEC(ZSTD(3))) ENGINE = MergeTree ORDER BY id",
    ],
    seed: seedT,
  },
  {
    name: "a table TTL",
    ddl: [
      tableOf(
        "at DateTime",
        "ENGINE = MergeTree ORDER BY id TTL at + INTERVAL 1 YEAR",
      ),
    ],
    seed: ["INSERT INTO t VALUES (1, now())"],
  },
  {
    name: "non-default table SETTINGS",
    ddl: [
      tableOf(
        "name String",
        "ENGINE = MergeTree ORDER BY id SETTINGS index_granularity = 1024, min_bytes_for_wide_part = 0",
      ),
    ],
    seed: seedT,
  },
  {
    name: "a SummingMergeTree with an index, a projection and a constraint",
    ddl: [
      tableOf(
        "n UInt64, day Date, INDEX days (day) TYPE minmax, CONSTRAINT positive CHECK n > 0, PROJECTION daily (SELECT day, sum(n) GROUP BY day)",
        "ENGINE = SummingMergeTree(n) PARTITION BY toMonday(day) ORDER BY (id, day) SETTINGS deduplicate_merge_projection_mode = 'drop'",
      ),
    ],
    seed: ["INSERT INTO t VALUES (1, 2, '2026-01-31')"],
  },
  {
    name: "a table on a named storage policy",
    ddl: [
      tableOf(
        "name String",
        "ENGINE = MergeTree ORDER BY id SETTINGS storage_policy = 'default'",
      ),
    ],
    seed: seedT,
    refused: unsupported("SETTINGS (storage_policy)"),
  },
  {
    name: "a column comment",
    ddl: [tableOf("name String COMMENT 'display name'")],
    seed: seedT,
  },
  {
    name: "a table comment",
    ddl: [
      tableOf("name String", "ENGINE = MergeTree ORDER BY id COMMENT 'events'"),
    ],
    seed: seedT,
  },
  {
    name: "a materialized view TO a table",
    ddl: [
      tableOf("country String"),
      "CREATE TABLE totals (country String, n UInt64) ENGINE = MergeTree ORDER BY country",
      "CREATE MATERIALIZED VIEW counts TO totals AS SELECT country, count() AS n FROM t GROUP BY country",
    ],
    seed: ["INSERT INTO t VALUES (1, 'GB'), (2, 'GB'), (3, 'DE')"],
  },
  {
    name: "a materialized view with an explicit DEFINER and SQL SECURITY",
    ddl: [
      tableOf("country String"),
      "CREATE TABLE totals (country String, n UInt64) ENGINE = MergeTree ORDER BY country",
      "CREATE MATERIALIZED VIEW counts TO totals DEFINER = CURRENT_USER SQL SECURITY DEFINER AS SELECT country, count() AS n FROM t GROUP BY country",
    ],
    seed: ["INSERT INTO t VALUES (1, 'GB')"],
  },
  {
    name: "a materialized view with an inner table",
    ddl: [
      tableOf("country String"),
      "CREATE MATERIALIZED VIEW counts ENGINE = SummingMergeTree PARTITION BY country ORDER BY (country, day) TTL day + INTERVAL 90 YEAR SETTINGS index_granularity = 1024 DEFINER = CURRENT_USER SQL SECURITY DEFINER POPULATE AS SELECT country, toDate('2026-01-01') AS day, count() AS n FROM t GROUP BY country, day",
    ],
    seed: ["INSERT INTO t VALUES (1, 'GB')"],
    onlyAdopted: /counts .*can only adopt one/,
  },
  {
    name: "a plain view",
    ddl: [tableOf("name String"), "CREATE VIEW names AS SELECT name FROM t"],
    seed: seedT,
  },
  {
    name: "ordinary views that read each other, with a comment and SELECT *",
    ddl: [
      tableOf("name String, n UInt8"),
      "CREATE VIEW z AS SELECT * FROM t WHERE n > 0 COMMENT 'it''s, z'",
      "CREATE VIEW b AS WITH [1] AS list SELECT id, toString(n) AS text FROM z WHERE id IN list UNION ALL SELECT id, name FROM t",
      "CREATE VIEW a (id UInt32) AS SELECT id FROM b",
    ],
    seed: ["INSERT INTO t VALUES (1, 'a', 2)"],
  },
  {
    name: "a view with a parameter",
    ddl: [
      tableOf("name String"),
      "CREATE VIEW one AS SELECT name FROM t WHERE id = {id:UInt32}",
    ],
    seed: seedT,
    refused: /\bone: .*parameter.* Select only supported objects with --table/,
  },
  {
    name: "views with SQL SECURITY INVOKER and NONE",
    ddl: [
      tableOf("name String"),
      "CREATE VIEW mine SQL SECURITY INVOKER AS SELECT name FROM t",
      "CREATE VIEW open SQL SECURITY NONE AS SELECT name FROM mine",
    ],
    seed: seedT,
  },
  {
    name: "an ordinary view with DEFINER",
    ddl: [
      tableOf("name String"),
      "CREATE VIEW secure (name String) DEFINER = CURRENT_USER SQL SECURITY DEFINER COMMENT 'x' AS SELECT name FROM t",
    ],
    seed: seedT,
  },
  {
    name: "a view with a user who has no effect",
    ddl: [
      tableOf("name String"),
      "CREATE VIEW secure DEFINER = CURRENT_USER SQL SECURITY NONE AS SELECT name FROM t",
    ],
    seed: seedT,
    refused:
      /\bsecure: .*The user has no effect with SQL SECURITY NONE.* Select only supported objects with --table/,
  },
  {
    name: "a view of merge()",
    // ClickHouse 26.3 stores the view with `currentDatabase()`, so Clickbox
    // takes it for a reader of any table with this name on the server. No other
    // test may use the name, because the files run in parallel.
    ddl: [
      "CREATE TABLE adopt_merged (id UInt32, name String) ENGINE = MergeTree ORDER BY id",
      "CREATE VIEW merged AS SELECT name FROM merge(currentDatabase(), '^adopt_merged$')",
    ],
    seed: ["INSERT INTO adopt_merged (id) VALUES (1), (2), (3)"],
    refused: /\bmerged: .*merge.* Select only supported objects with --table/,
  },
  {
    name: "a materialized view that reads an ordinary view",
    ddl: [
      tableOf("name String"),
      "CREATE TABLE copy (name String) ENGINE = MergeTree ORDER BY name",
      "CREATE VIEW names AS SELECT name FROM t",
      "CREATE MATERIALIZED VIEW mv TO copy AS SELECT name FROM names",
    ],
    seed: seedT,
    refused: /\bmv: .*names.* Select only supported objects with --table/,
  },
  {
    name: "a dictionary",
    ddl: [
      "CREATE TABLE t (id UInt64, name String) ENGINE = MergeTree ORDER BY id",
      "CREATE DICTIONARY names (id UInt64, name String) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 't')) LAYOUT(FLAT()) LIFETIME(0)",
    ],
    seed: ["INSERT INTO t VALUES (1, 'a')"],
  },
  {
    name: "a Memory table",
    ddl: ["CREATE TABLE t (id UInt32, name String) ENGINE = Memory"],
    seed: ["INSERT INTO t VALUES (1, 'a')"],
  },
  {
    name: "a table on an unmanaged engine (Log)",
    ddl: [
      tableOf("name String"),
      "CREATE TABLE audit (id UInt32) ENGINE = Log",
    ],
    seed: ["INSERT INTO audit VALUES (1)", ...seedT],
    refused:
      /\baudit \(Log\): Unsupported or incomplete definitions\. Select supported objects with --table\./,
  },
];

const prepare = (client: ClickHouseClient, shape: Shape) =>
  Effect.gen(function* () {
    for (const sql of [...shape.ddl, ...shape.seed])
      yield* command(client, sql);
  });

serverTests("Adopting existing databases", (it) => {
  for (const shape of shapes)
    it.effect(
      shape.refused
        ? `refuses ${shape.name} and records nothing`
        : `adopts ${shape.name}` +
            (shape.onlyAdopted ? "" : " and replays it identically"),
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const dir = yield* fs.makeTempDirectoryScoped();
          const source = yield* database;
          yield* prepare(source.client, shape);
          const counts = `SELECT name, toUInt32(total_rows) AS n FROM system.tables WHERE database='${source.name}' AND total_rows IS NOT NULL ORDER BY name`;
          const before = yield* rows(source.client, counts);
          const { journal, cwd } = yield* ownJournal;
          const exec = project(source.url, dir, cwd);
          if (shape.refused) {
            yield* exec(["migrate", "adopt"], shape.refused);
            yield* exec(
              ["migrate", "adopt", "--apply"],
              /Cannot read or write migrations/,
            );
            expect(yield* fs.readDirectory(dir)).toEqual([]);
            expect(
              yield* journalRows(source.client, journal, source.name),
            ).toBe(0);
            expect(yield* rows(source.client, counts)).toEqual(before);
            return;
          }
          const captured = yield* exec(["migrate", "adopt"]);
          const live = yield* definitions(source.client, source.name);
          expect([...captured.objects].sort()).toEqual(
            live.map((o) => o.name).filter((name) => name !== hidden),
          );
          expect(yield* exec(["migrate", "adopt", "--apply"])).toMatchObject({
            recorded: true,
            objects: captured.objects,
          });
          expect(yield* exec(["schema", "diff"])).toEqual({ changes: [] });
          expect(yield* exec(["migrate", "status"])).toMatchObject({
            applied: captured.objects.length,
            pending: 0,
          });
          expect(yield* journalRows(source.client, journal, source.name)).toBe(
            1,
          );
          expect(yield* rows(source.client, counts)).toEqual(before);
          // The baseline must name no database, so it replays anywhere.
          const baseline = yield* fs.readFileString(
            join(dir, "migrations", captured.baseline),
          );
          expect(baseline).not.toContain(source.name);

          const target = yield* database;
          const replay = project(target.url, dir, cwd);
          if (shape.onlyAdopted) {
            yield* replay(["migrate", "apply"], shape.onlyAdopted);
            expect(yield* definitions(target.client, target.name)).toEqual([]);
            return;
          }
          if (shape.name.includes("DEFINER")) {
            const file = join(dir, "migrations", captured.baseline);
            expect(baseline).toMatch(/DEFINER = \S+ SQL SECURITY DEFINER/);
            yield* fs.writeFileString(
              file,
              baseline.replace(/DEFINER = \S+/, "DEFINER = cb_missing_definer"),
            );
            yield* replay(
              ["migrate", "apply"],
              /Cannot verify materialized view DEFINER cb_missing_definer|The user cb_missing_definer, who has to run secure, does not exist/,
            );
            expect(yield* definitions(target.client, target.name)).toEqual([]);
            yield* fs.writeFileString(file, baseline);
          }
          expect((yield* replay(["migrate", "apply"])).applied).toHaveLength(
            captured.objects.length,
          );
          expect(yield* definitions(target.client, target.name)).toEqual(live);
          expect(yield* replay(["schema", "diff"])).toEqual({ changes: [] });
          expect(yield* replay(["migrate", "status"])).toMatchObject({
            pending: 0,
          });
        }),
    );

  it.effect(
    "adopts views that match their tables, or says how to fix them",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();
        const { client, url } = yield* database;
        const { cwd } = yield* ownJournal;
        const run = project(url, dir, cwd);
        const send = (sql: string) => command(client, sql);
        yield* send(
          "CREATE TABLE t (id UInt32, n UInt8, m UInt8) ENGINE = MergeTree ORDER BY id",
        );
        yield* send("CREATE VIEW v AS SELECT * FROM t");
        yield* send("CREATE VIEW w AS SELECT n FROM v");
        yield* send("CREATE VIEW other AS SELECT id FROM t");
        const select = (...names: string[]) => [
          "migrate",
          "adopt",
          ...names.flatMap((name) => ["--table", name]),
        ];
        yield* run(select("t", "w"), /w: Include dependency --table v/);
        yield* run(
          ["schema", "pull", "--external", "--table", "v"],
          /v: Select an unmanaged source table/,
        );
        // Both views return n as UInt8 from here on.
        yield* send("ALTER TABLE t MODIFY COLUMN n UInt32");
        yield* send("ALTER TABLE t ADD COLUMN late UInt8");
        const fix = [
          "CREATE OR REPLACE VIEW v AS SELECT * FROM t",
          "CREATE OR REPLACE VIEW w AS SELECT n FROM v",
        ];
        yield* run(
          ["migrate", "adopt"],
          [
            /v, w: ClickHouse keeps the columns .*View v returns n as UInt8, but its query now gives UInt32/,
            /Run this on the target and adopt again/,
            ...fix.map((sql) => RegExp(sql.replaceAll("*", "\\*"))),
          ],
        );
        expect(yield* fs.readDirectory(dir)).toEqual([]);
        // The way to leave them out still works.
        const partial = yield* fs.makeTempDirectoryScoped();
        expect(
          (yield* project(url, partial, cwd)(select("t", "other"))).objects,
        ).toEqual(["t", "other"]);
        for (const sql of fix) yield* send(sql);
        // This view only misses a column, so what it returns is right.
        yield* send("ALTER TABLE t ADD COLUMN later UInt8");
        expect((yield* run(["migrate", "adopt"])).objects).toEqual([
          "t",
          "other",
          "v",
          "w",
        ]);
        expect((yield* run(["migrate", "adopt", "--apply"])).recorded).toBe(
          true,
        );
        expect(yield* run(["schema", "diff"])).toEqual({ changes: [] });
        const file = (name: string) => join(dir, "schema", name + ".sql");
        const saved = (name: string) => fs.readFileString(file(name));
        expect(yield* saved("w")).toBe("CREATE VIEW w AS SELECT n FROM v;\n");
        expect(yield* saved("v")).toMatch(
          /^CREATE VIEW v \(.*`late` UInt8\) AS/,
        );
        expect(
          (yield* run(["migrate", "generate", "same", "--preview"])).sql,
        ).toEqual([]);
        // w follows its table without an edit.
        yield* fs.writeFileString(
          file("v"),
          "CREATE VIEW v AS SELECT * FROM t;",
        );
        yield* fs.writeFileString(
          file("t"),
          (yield* saved("t")).replace("`n` UInt32", "`n` UInt64"),
        );
        expect(
          (yield* run(["migrate", "generate", "wide", "--allow-rewrite"])).sql,
        ).toEqual([
          "ALTER TABLE t MODIFY COLUMN n UInt64;",
          ...fix.map((sql) => sql + ";"),
        ]);
        const { confirmation } = yield* run(["migrate", "plan"]);
        yield* run(["migrate", "apply", "--confirm", confirmation]);
        expect(yield* run(["schema", "diff"])).toEqual({ changes: [] });
      }),
  );

  it.effect("compares each view with the live columns of the others", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { client, url } = yield* database;
      const { cwd } = yield* ownJournal;
      const adopt = Effect.fn(function* (views: string[], refused?: RegExp) {
        const dir = yield* fs.makeTempDirectoryScoped();
        const run = project(url, dir, cwd);
        for (const view of views)
          yield* command(client, "CREATE OR REPLACE VIEW " + view);
        yield* run(["migrate", "adopt"], refused);
        if (refused) return;
        expect(
          (yield* run(["migrate", "generate", "same", "--preview"])).sql,
        ).toEqual([]);
      });
      yield* command(
        client,
        "CREATE TABLE t (id UInt32, n UInt8) ENGINE = MergeTree ORDER BY id",
      );
      // w reads the columns of v by position, and v lists them in another order.
      const v = "v (n UInt8, id UInt32) AS SELECT * FROM t";
      const zeros =
        "AS SELECT toUInt8(0) AS x, toUInt8(0) AS y UNION ALL SELECT * FROM v";
      yield* adopt(
        [v, "w (x UInt32, y UInt8) " + zeros],
        /w: ClickHouse keeps .*View w returns x as UInt32, but its query now gives UInt8/,
      );
      yield* adopt([v, "w " + zeros]);
      // Without its list, v would return too many columns for w.
      yield* adopt([
        "v (id UInt32) AS SELECT * FROM t",
        "w AS SELECT 1 AS x UNION ALL SELECT * FROM v",
      ]);
      // The new v has a column more, so the query of w fails then.
      yield* adopt(
        [
          "v (id UInt8) AS SELECT * FROM t",
          "w AS SELECT 1 AS x UNION ALL SELECT * FROM v",
        ],
        /v: ClickHouse keeps .*View v returns id as UInt8, but its query now gives UInt32\. View w cannot be read after that/,
      );
      // A view that fails already is named, whatever comes before it.
      yield* command(
        client,
        "CREATE VIEW x (gone UInt8) AS SELECT gone FROM t",
      );
      const fails = /"x: The query of this view fails\. .*gone.*Fix or drop/;
      yield* adopt(
        ["v (id UInt8) AS SELECT * FROM t", "w AS SELECT id FROM v"],
        fails,
      );
      yield* adopt(["v AS SELECT * FROM t", "w AS SELECT * FROM v"], fails);
    }),
  );

  it.effect.skipIf(!createUsers)(
    "requires explicit selection when database visibility is incomplete",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();
        const source = yield* database;
        for (const name of ["a", "b", "hidden"])
          yield* command(
            source.client,
            `CREATE TABLE ${name} (id UInt32) ENGINE = MergeTree ORDER BY id`,
          );
        const user = yield* role(source.url, [
          `SELECT ON ${source.name}.a`,
          `SELECT ON ${source.name}.b`,
          "SELECT, INSERT, CREATE TABLE, CREATE DATABASE ON clickbox.*",
        ]);
        const { cwd } = yield* ownJournal;
        const restricted = project(user.url, dir, cwd);
        yield* restricted(
          ["migrate", "adopt"],
          /database-wide SHOW TABLES.*--table/,
        );
        expect(yield* fs.readDirectory(dir)).toEqual([]);
        const captured = yield* restricted([
          "migrate",
          "adopt",
          "--table",
          "a",
          "--table",
          "b",
        ]);
        expect(captured.objects).toEqual(["a", "b"]);
        expect(
          (yield* restricted(["migrate", "adopt", "--apply"])).recorded,
        ).toBe(true);
        expect(yield* restricted(["migrate", "status"])).toMatchObject({
          applied: 2,
          pending: 0,
        });
        expect(yield* restricted(["schema", "diff"])).toEqual({ changes: [] });
        // An account that sees everything gets the same clean report, because
        // drift covers managed objects only.
        expect(
          yield* project(source.url, dir, cwd)(["schema", "diff"]),
        ).toEqual({
          changes: [],
        });
        // Naming the hidden table is refused rather than silently skipped.
        const other = yield* fs.makeTempDirectoryScoped();
        yield* project(user.url, other)(
          ["migrate", "adopt", "--table", "hidden"],
          /hidden: Missing or invisible on this target/,
        );
      }),
  );

  // Uses the default clickbox.migrations journal, like a project without config.
  it.effect("records adoption once when --apply runs again", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const source = yield* database;
      yield* command(
        source.client,
        "CREATE TABLE t (id UInt32) ENGINE = MergeTree ORDER BY id",
      );
      const run = project(source.url, dir);
      yield* run(["migrate", "adopt"]);
      expect((yield* run(["migrate", "adopt", "--apply"])).recorded).toBe(true);
      const once = yield* rows(
        source.client,
        `SELECT path, digest, phase, attempt FROM clickbox.migrations WHERE database_name='${source.name}' ORDER BY ALL`,
      );
      expect(once).toHaveLength(1);
      expect((yield* run(["migrate", "adopt", "--apply"])).recorded).toBe(true);
      expect(
        yield* rows(
          source.client,
          `SELECT path, digest, phase, attempt FROM clickbox.migrations WHERE database_name='${source.name}' ORDER BY ALL`,
        ),
      ).toEqual(once);
      expect((yield* run(["migrate", "apply"])).applied).toEqual([]);
      yield* command(source.client, "CREATE TABLE replacement AS t");
      yield* command(source.client, "EXCHANGE TABLES t AND replacement");
      yield* run(["schema", "diff"], /replaced/);
      yield* run(["migrate", "apply"], /Managed schema drift/);

      // The row of another run can arrive late. It must not bring the identity
      // of the old table back.
      const { confirmation } = yield* run(["schema", "accept"]);
      yield* run(["schema", "accept", "--confirm", confirmation]);
      const late = (digest: string) =>
        command(
          source.client,
          `INSERT INTO clickbox.migrations (project, database_name, path, digest, attempt, phase, table_ids) SELECT project, database_name, path, ${digest}, toString(generateUUIDv4()), phase, table_ids FROM clickbox.migrations WHERE database_name='${source.name}' AND phase='adopted' LIMIT 1`,
        );
      yield* late("digest");
      expect((yield* run(["migrate", "status"])).pending).toBe(0);
      expect(yield* run(["schema", "diff"])).toEqual({ changes: [] });
      expect((yield* run(["migrate", "apply"])).applied).toEqual([]);
      yield* late("'other'");
      yield* run(["migrate", "status"], /differs|diverge/i);
    }),
  );

  it.effect(
    "ignores its own journal in the target database and objects in other databases",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const source = yield* database;
        const elsewhere = yield* database;
        yield* command(
          source.client,
          "CREATE TABLE t (id UInt32) ENGINE = MergeTree ORDER BY id",
        );
        yield* command(
          elsewhere.client,
          "CREATE TABLE t (id UInt32, other String) ENGINE = MergeTree ORDER BY id",
        );
        yield* command(
          elsewhere.client,
          "CREATE TABLE audit (id UInt32) ENGINE = Log",
        );
        const config = `export default { journal: "${source.name}.journal" };\n`;
        const first = yield* fs.makeTempDirectoryScoped();
        yield* fs.writeFileString(join(first, "clickbox.config.ts"), config);
        const run = project(source.url, first);
        expect((yield* run(["migrate", "adopt"])).objects).toEqual(["t"]);
        expect((yield* run(["migrate", "adopt", "--apply"])).recorded).toBe(
          true,
        );
        expect(
          (yield* rows<{ name: string }>(
            source.client,
            `SELECT name FROM system.tables WHERE database='${source.name}' ORDER BY name`,
          )).map((r) => r.name),
        ).toEqual(["journal", "t"]);
        expect(yield* run(["schema", "diff"])).toEqual({ changes: [] });
        // A fresh capture with the same configuration skips the journal.
        const second = yield* fs.makeTempDirectoryScoped();
        yield* fs.writeFileString(join(second, "clickbox.config.ts"), config);
        expect(
          (yield* project(source.url, second)(["migrate", "adopt"])).objects,
        ).toEqual(["t"]);
        const baseline = (yield* fs.readDirectory(join(second, "migrations")))
          .filter((name) => name.endsWith("_adopt"))
          .map((name) => join(second, "migrations", name, "migration.sql"));
        expect(baseline).toHaveLength(1);
        expect(yield* fs.readFileString(baseline[0]!)).not.toMatch(
          /journal|other|audit/,
        );
      }),
  );

  it.effect(
    "a materialized view in an unrelated database does not block a change here, but one that reads this database does",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();
        const own = yield* database;
        const unrelated = yield* database;
        yield* command(
          own.client,
          "CREATE TABLE src (id UInt32, extra String) ENGINE = MergeTree ORDER BY id",
        );
        yield* command(own.client, "INSERT INTO src VALUES (1, 'x')");
        const { cwd } = yield* ownJournal;
        const run = project(own.url, dir, cwd);
        yield* run(["migrate", "adopt"]);
        expect((yield* run(["migrate", "adopt", "--apply"])).recorded).toBe(
          true,
        );
        const change = yield* run(["migrate", "create", "drop_extra"]);
        yield* fs.writeFileString(
          change.path,
          "ALTER TABLE src DROP COLUMN extra",
        );
        // Views of shapes Clickbox never manages. Each one reads and writes
        // only the unrelated database, so other suites never depend on them.
        for (const sql of [
          "CREATE TABLE o (id UInt32, c String) ENGINE = MergeTree ORDER BY id",
          "CREATE TABLE u (c String, label String) ENGINE = MergeTree ORDER BY c",
          "CREATE TABLE ot (c String, n UInt64) ENGINE = MergeTree ORDER BY c",
          "CREATE MATERIALIZED VIEW definer TO ot DEFINER = CURRENT_USER SQL SECURITY DEFINER AS SELECT c, count() AS n FROM o GROUP BY c",
          "CREATE MATERIALIZED VIEW refreshed REFRESH EVERY 1 HOUR TO ot AS SELECT c, count() AS n FROM o GROUP BY c",
          "CREATE MATERIALIZED VIEW joined TO ot AS SELECT o.c AS c, count() AS n FROM o INNER JOIN u ON o.c = u.c GROUP BY c",
          "CREATE MATERIALIZED VIEW inner ENGINE = MergeTree ORDER BY c AS WITH x AS (SELECT c FROM o) SELECT c, row_number() OVER (PARTITION BY c) AS n FROM x",
        ])
          yield* command(unrelated.client, sql);
        // A view elsewhere that reads src is a real dependency and blocks.
        yield* command(
          unrelated.client,
          `CREATE MATERIALIZED VIEW reads TO ot AS SELECT extra AS c, count() AS n FROM ${own.name}.src GROUP BY c`,
        );
        yield* run(["migrate", "plan"], /Live dependency on src/);
        yield* command(unrelated.client, "DROP VIEW reads SYNC");
        // So does a view elsewhere that writes into src.
        yield* command(
          unrelated.client,
          `CREATE MATERIALIZED VIEW writes TO ${own.name}.src AS SELECT id, c AS extra FROM o`,
        );
        yield* run(
          ["migrate", "plan"],
          new RegExp(
            "Live dependency from " +
              unrelated.name +
              "\\.writes writes into src",
          ),
        );
        yield* command(unrelated.client, "DROP VIEW writes SYNC");
        const plan = yield* run(["migrate", "plan"]);
        expect(plan.confirmation).toMatch(/^[0-9a-f]{20}$/);
        expect(
          (yield* run(["migrate", "apply", "--confirm", plan.confirmation]))
            .applied,
        ).toHaveLength(1);
        expect(yield* run(["schema", "diff"])).toEqual({ changes: [] });
      }),
  );
});
