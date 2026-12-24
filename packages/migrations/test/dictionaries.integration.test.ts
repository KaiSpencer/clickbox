import { dirname, join } from "node:path";
import { platform } from "@clickbox/core/platform";
import { classifyMigration } from "@clickbox/core/lexer";
import { AnalysisEngine, Database, DatabaseError } from "@clickbox/core";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem, Layer } from "effect";
import { checkDesired, generate } from "../src/generate.ts";
import { localAnalysis } from "../src/local.ts";
import { classify } from "../src/model.ts";
import { review } from "../src/review.ts";
import { earlyLookups, openReplay } from "../src/schema.ts";
import { load } from "../src/source.ts";
import { validateDeployment } from "../src/validate.ts";
import { accepted, refused, seed, setup } from "./lookup-cases.ts";

const history = (statements: readonly string[]) =>
  Effect.forEach(statements, (sql, i) =>
    Effect.map(classifyMigration(sql), (step) => ({
      ...step,
      sql,
      path: `${i}/migration.sql`,
      digest: "test",
    })),
  );
const src =
  "CREATE TABLE src (id UInt64, name String, n UInt8, e UInt8 EPHEMERAL) ENGINE=MergeTree ORDER BY id";
const dictionary = (name: string, source: string, columns = "name String") =>
  `CREATE DICTIONARY ${name} (id UInt64, ${columns}) PRIMARY KEY id SOURCE(${source}) LAYOUT(HASHED()) LIFETIME(300)`;
const d = dictionary("d", "CLICKHOUSE(TABLE 'src')");
const pg = dictionary("pg", "POSTGRESQL(NAME pg_users TABLE 'users')");
// The defaults of src itself cannot use d, which reads it.
const t = "CREATE TABLE t (id UInt64) ENGINE=MergeTree ORDER BY id";
const byName =
  "ALTER TABLE t ADD COLUMN x String DEFAULT dictGet('d', 'name', id)";
const plainView =
  "CREATE VIEW v AS SELECT dictGet('d', 'name', id) AS x FROM src";
const mv =
  "CREATE MATERIALIZED VIEW mv TO o AS SELECT dictGet('d', 'name', id) AS x FROM src";
const drop = "DROP DICTIONARY d";
const used = (by: string) => `Dictionary d is used by ${by}.`;
const reads = (what: string) =>
  `Dictionary d reads ${what}. Drop the dictionary before this statement and create it again after it.`;

it.effect.each<readonly [string, readonly string[], true | string]>([
  ["a table and a remote source", [src, d, pg], true],
  ["DROP and CREATE", [src, d, "DROP DICTIONARY d", d], true],
  [
    "a change to a column that it does not read",
    [
      src,
      d,
      "ALTER TABLE src DROP COLUMN n",
      "ALTER TABLE src ADD COLUMN x UInt8",
      "ALTER TABLE src COMMENT COLUMN name 'x'",
    ],
    true,
  ],
  [
    "the source after the dictionary is gone",
    [src, d, "DROP DICTIONARY d", "DROP TABLE src"],
    true,
  ],
  ["DROP IF EXISTS of nothing", [src, "DROP DICTIONARY IF EXISTS d"], true],
  [
    "DROP of nothing",
    [src, "DROP DICTIONARY d"],
    "No dictionary d exists at this point.",
  ],
  [
    "DROP DICTIONARY of a table",
    [src, "DROP DICTIONARY src"],
    "Use DROP TABLE",
  ],
  [
    "DROP DICTIONARY of a view",
    [src, "CREATE VIEW v AS SELECT id FROM src", "DROP DICTIONARY v"],
    "Use DROP VIEW",
  ],
  ["a second one", [src, d, d], "d already exists at this point"],
  ["the name of a table", [src, d.replace(" d ", " src ")], "already exists"],
  [
    "the name of a view",
    [src, "CREATE VIEW d AS SELECT id FROM src", d],
    "d already exists at this point.",
  ],
  // ClickHouse would replace the dictionary with the view.
  [
    "CREATE OR REPLACE VIEW over it",
    [src, d, "CREATE OR REPLACE VIEW d AS SELECT id FROM src"],
    "d already exists at this point, as a dictionary.",
  ],
  ["DROP TABLE", [src, d, "DROP TABLE d"], "d is a dictionary."],
  ["DROP VIEW", [src, d, "DROP VIEW d"], "d is a dictionary."],
  [
    "an insert",
    [src, d, "INSERT INTO d VALUES (1, 'a')"],
    "d is a dictionary.",
  ],
  [
    "a table that no migration creates",
    [d],
    "A dictionary can only read a table that an earlier migration creates, and src is not one.",
  ],
  [
    "a view as its source",
    [
      src,
      "CREATE VIEW v AS SELECT id, name FROM src",
      d.replace("'src'", "'v'"),
    ],
    "and v is not one.",
  ],
  [
    "a dictionary as its source",
    [src, d, dictionary("d2", "CLICKHOUSE(TABLE 'd')")],
    "and d is not one.",
  ],
  [
    "a column that the source does not have",
    [src, dictionary("d", "CLICKHOUSE(TABLE 'src')", "x String")],
    "The dictionary reads src.x",
  ],
  [
    "a column that is not stored",
    [src, dictionary("d", "CLICKHOUSE(TABLE 'src')", "e UInt8")],
    "The dictionary reads src.e",
  ],
  ["dropping its source", [src, d, "DROP TABLE src"], reads("src")],
  ["renaming its source", [src, d, "RENAME TABLE src TO other"], reads("src")],
  [
    "swapping its source",
    [src, src.replace("src", "other"), d, "EXCHANGE TABLES other AND src"],
    reads("src"),
  ],
  [
    "dropping a column that it reads",
    [src, d, "ALTER TABLE src DROP COLUMN name"],
    reads("src.name"),
  ],
  [
    "the same beside another action",
    [src, d, "ALTER TABLE src ADD COLUMN x UInt8, DROP COLUMN name"],
    reads("src.name"),
  ],
  [
    "renaming a column that it reads",
    [src, d, "ALTER TABLE src RENAME COLUMN name TO x"],
    reads("src.name"),
  ],
  [
    "widening a column that it reads",
    [
      src,
      dictionary("d", "CLICKHOUSE(TABLE 'src')", "n UInt8"),
      "ALTER TABLE src MODIFY COLUMN n UInt16",
    ],
    reads("src.n"),
  ],
  [
    "an index and a projection named source",
    [
      "CREATE TABLE t (id UInt64, a UInt8, source String, INDEX source (lower(source)) TYPE bloom_filter GRANULARITY 1) ENGINE=MergeTree ORDER BY id",
      "ALTER TABLE t DROP INDEX source",
      "ALTER TABLE t ADD INDEX source (lower(source)) TYPE bloom_filter GRANULARITY 1",
      "ALTER TABLE t ADD PROJECTION source (SELECT (a), count() GROUP BY a)",
    ],
    true,
  ],
  [
    "a missing semicolon",
    [src + "\n" + d.replace("TABLE 'src'", "PASSWORD 'TOPSECRET'")],
    "Syntax error at line 2, column 1.",
  ],
  [
    "a view that reads it",
    [src, d, "CREATE VIEW v AS SELECT id FROM d"],
    "A view cannot read the dictionary d as a table. Use dictGet or dictHas.",
  ],
  [
    "a materialized view that reads it",
    [
      src,
      d,
      "CREATE TABLE o (id UInt64) ENGINE=MergeTree ORDER BY id",
      "CREATE MATERIALIZED VIEW mv TO o AS SELECT src.id AS id FROM src INNER JOIN d ON d.id = src.id",
    ],
    "A view cannot read the dictionary d as a table. Use dictGet or dictHas.",
  ],
  [
    "lookups in defaults and views",
    [
      src,
      d,
      t,
      byName,
      plainView,
      "CREATE TABLE o (x String) ENGINE=Memory",
      mv,
    ],
    true,
  ],
  [
    "every form of a lookup",
    [
      src,
      dictionary("d", "CLICKHOUSE(TABLE 'src')", "name String, n UInt8"),
      `CREATE TABLE t (id UInt64,
        a String DEFAULT dictGetOrDefault('d', 'name', id, 'x'),
        b String MATERIALIZED dictGetString('d', 'name', id),
        c Nullable(String) DEFAULT dictGetOrNull('d', 'name', id),
        e UInt8 ALIAS dictHas('d', id),
        f Tuple(String, UInt8) DEFAULT dictGet('d', ('name', 'n'), id)) ENGINE=MergeTree ORDER BY id`,
    ],
    true,
  ],
  ...(
    [
      ["no dictionary", "dictGet('x', 'name', id)", "No dictionary x exists"],
      ["no attribute", "dictGet('d', 'nope', id)", "no attribute nope."],
      ["the key", "dictGet('d', 'id', id)", "no attribute id."],
      ["an identifier", "dictGet(d, 'name', id)", "in single quotes"],
      ["a database", "dictGet('app.d', 'name', id)", "without the name of"],
    ] as const
  ).flatMap(([what, call, reason]) =>
    [
      `ALTER TABLE t ADD COLUMN x String DEFAULT ${call}`,
      `CREATE VIEW v AS SELECT ${call} AS x FROM src`,
    ].map(
      (sql) =>
        [`${what} in ${sql.slice(0, 11)}`, [src, d, t, sql], reason] as const,
    ),
  ),
  [
    "a default that uses a dictionary of its own table",
    [src, d, byName.replace("TABLE t", "TABLE src")],
    "Dictionary d needs the rows of src, so no default of src can use it.",
  ],
  [
    "the same with a key without a column",
    [
      src,
      d,
      t,
      byName.replace("id)", "rand64())"),
      dictionary("e", "CLICKHOUSE(TABLE 't')", "x String"),
      "ALTER TABLE src ADD COLUMN x String DEFAULT dictGet('e', 'x', id)",
    ],
    "Dictionary e needs the rows of src, so no default of src can use it.",
  ],
  [
    "a dictionary that a default uses with such a key",
    [src, d, t, byName.replace("id)", "rand64())"), drop],
    used("the DEFAULT expression of t.x"),
  ],
  [
    "the same through another table",
    [
      src,
      d,
      t,
      byName,
      dictionary("e", "CLICKHOUSE(TABLE 't')", "x String"),
      "ALTER TABLE src ADD COLUMN x String DEFAULT dictGet('e', 'x', id)",
    ],
    "Dictionary e needs the rows of src, so no default of src can use it.",
  ],
  [
    "a lookup in another clause",
    [src, d, "ALTER TABLE src ADD INDEX i dictHas('d', id) TYPE minmax"],
    "function dictHas",
  ],
  [
    "DROP under a default",
    [src, d, t, byName, drop],
    used("the DEFAULT expression of t.x"),
  ],
  [
    "DROP under a renamed default",
    [src, d, t, byName, "ALTER TABLE t RENAME COLUMN x TO y", drop],
    used("the DEFAULT expression of t.y"),
  ],
  ["DROP under a view", [src, d, plainView, drop], used("the view v")],
  [
    "DROP under a materialized view",
    [src, d, "CREATE TABLE o (x String) ENGINE=Memory", mv, drop],
    used("the view mv"),
  ],
  [
    "DROP after every use is gone",
    [
      src,
      d,
      t,
      byName,
      plainView,
      "CREATE TABLE o (x String) ENGINE=Memory",
      mv,
      "ALTER TABLE t DROP COLUMN x",
      "CREATE OR REPLACE VIEW v AS SELECT id FROM src",
      "DROP VIEW mv",
      drop,
    ],
    true,
  ],
  [
    "DROP after MODIFY QUERY added a use",
    [
      src,
      d,
      "CREATE TABLE o (x String) ENGINE=Memory",
      "CREATE MATERIALIZED VIEW mv TO o AS SELECT name AS x FROM src",
      "ALTER TABLE mv MODIFY QUERY SELECT dictGet('d', 'name', id) AS x FROM src",
      drop,
    ],
    used("the view mv"),
  ],
])("validates %s", ([, statements, expected]) =>
  Effect.gen(function* () {
    const result = yield* Effect.result(
      Effect.flatMap(history(statements), validateDeployment),
    );
    if (expected === true) expect(result._tag).toBe("Success");
    else {
      expect(result._tag).toBe("Failure");
      expect(String((result as any).failure.message)).toContain(expected);
      expect(String((result as any).failure)).not.toContain("TOPSECRET");
    }
  }),
);

it.effect("needs approval to drop one, and none to create it", () =>
  Effect.gen(function* () {
    const steps = yield* history([
      src,
      d,
      "DROP DICTIONARY d",
      "DROP DICTIONARY IF EXISTS d",
    ]);
    const reviewed = yield* validateDeployment(steps);
    expect(
      steps.slice(1).map((s) => {
        const { approval, compatibility, dataImpact } = classify(s, reviewed);
        return { approval, compatibility, dataImpact };
      }),
    ).toEqual([
      { approval: false, compatibility: "additive", dataImpact: "none" },
      { approval: true, compatibility: "breaking", dataImpact: "none" },
      { approval: false, compatibility: "additive", dataImpact: "none" },
    ]);
    expect(steps.slice(1).map((s) => review(s, reviewed).warnings)).toEqual([
      [
        "Clickbox has not contacted the source. To test it after applying, run SYSTEM RELOAD DICTIONARY d.",
      ],
      ["Queries that use the dictionary fail until it exists again."],
      [expect.stringContaining("Nothing to drop.")],
    ]);
  }),
);

it.effect("warns that inserts and queries need the source", () =>
  Effect.gen(function* () {
    const steps = yield* history([src, d, t, byName, plainView]);
    const reviewed = yield* validateDeployment(steps);
    const [added, view] = steps.slice(3).map((s) => review(s, reviewed));
    expect(added!.warnings.join()).toContain(
      "t uses the dictionary d. While ClickHouse cannot load it",
    );
    expect(added!.warnings.join()).toContain("until a merge stores it");
    expect(view!.warnings.join()).toContain("v uses the dictionary d.");
    expect(view!.warnings.join()).not.toContain("until a merge stores it");
  }),
);

it.layer(platform, { excludeTestServices: true })("replay", (it) => {
  it.effect("runs seeds without contacting the source", () =>
    Effect.gen(function* () {
      const replay = yield* openReplay();
      const steps = yield* history([
        src,
        pg,
        t,
        byName.replace("'d'", "'pg'"),
        "INSERT INTO t (id) VALUES (1)",
      ]);
      const state = yield* replay.checked(steps);
      expect(state.find((o) => o.name === "pg")?.sql).toContain(
        "SOURCE(POSTGRESQL(NAME pg_users TABLE 'users'))",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("keeps lookups without the name of the database", () =>
    Effect.gen(function* () {
      const replay = yield* openReplay();
      const state = yield* replay.at(
        yield* history([src, d, t, byName, plainView]),
      );
      const shown = state.map((t) => t.sql).join();
      expect(shown.match(/dictGet\('d', 'name', id\)/g)).toHaveLength(2);
    }).pipe(Effect.scoped),
  );

  const cases = (...after: string[]) => history([...setup, d, ...after]);
  const refusal =
    /^ClickHouse already needs the rows of the dictionary d to run this/;
  it.effect.each(accepted)("accepts %s, also with rows", (sql) =>
    Effect.gen(function* () {
      const replay = yield* openReplay();
      const after = [
        "ALTER TABLE t ADD COLUMN z UInt8",
        "ALTER TABLE t ADD COLUMN w UInt8",
      ];
      // Without a seed, the checks of views run between the statements.
      for (const steps of [
        yield* cases(sql, ...after),
        yield* cases(seed, seed, sql, seed, ...after),
      ])
        yield* replay.checked(steps, steps);
    }).pipe(Effect.scoped),
  );
  it.effect.each(refused)("refuses %s, also after a seed", (sql) =>
    Effect.gen(function* () {
      const replay = yield* openReplay();
      const refuses = (
        steps: Effect.Success<ReturnType<typeof cases>>,
        run: Effect.Effect<unknown, any, any>,
      ) =>
        Effect.map(Effect.flip(run), (error) => {
          expect(error.reason).toMatch(refusal);
          expect(steps.find((s) => s.path === error.path)?.sql).toBe(sql);
        });
      const plain = yield* cases(sql);
      yield* refuses(plain, replay.at(plain, plain));
      expect(yield* replay.early(plain)).toEqual([
        { dictionary: "d", path: plain.at(-1)!.path },
      ]);
      const seeded = yield* cases(seed, sql, seed);
      yield* refuses(seeded, replay.checked(seeded, seeded));
      yield* refuses(seeded, replay.checked(seeded, seeded.slice(-2)));
      // Here it is applied, and only the last seed is new.
      yield* replay.checked(seeded, seeded.slice(-1));
    }).pipe(Effect.scoped),
  );

  it.effect("accepts an applied lookup that needs the rows", () =>
    Effect.gen(function* () {
      const root = join(
        yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped(),
        "migrations",
      );
      const folded =
        "ALTER TABLE t ADD COLUMN x String DEFAULT dictGet('d', 'name', fixed)";
      const again = folded.replace(" x ", " z ");
      const steps = yield* history([
        ...setup,
        d,
        d.replace("DICTIONARY d", "DICTIONARY e"),
        folded,
        // ClickHouse loads d again for this.
        "ALTER TABLE t ADD COLUMN y UInt8",
        again,
        again.replace(" z ", " w ").replace("'d'", "'e'"),
      ]);
      // The second time from the cache.
      for (const _ of [1, 2])
        for (const [applied, end, refused] of [
          [4, 5, 4],
          [5, 6, undefined],
          [5, 7, undefined],
          [5, 8, 7],
          [8, 8, undefined],
        ] as const)
          yield* Effect.scoped(
            Effect.gen(function* () {
              const replay = yield* openReplay(root);
              yield* replay.checked(steps.slice(0, applied), []);
              const result = yield* Effect.result(
                replay.checked(steps.slice(0, end), steps.slice(applied, end)),
              );
              const failed: any =
                result._tag === "Failure" ? result.failure : undefined;
              expect(failed?.path, `${applied} to ${end}`).toBe(
                refused === undefined ? undefined : steps[refused]!.path,
              );
              if (failed)
                expect(failed.reason).toMatch(
                  /already needs the rows of the dictionary/,
                );
            }),
          );
      expect(
        (yield* earlyLookups(steps, root)).map(({ path }) => path),
      ).toEqual([steps[4]!.path, steps[7]!.path]);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    ["last/migration.sql#1", "last/migration.sql#2"],
    ["last/001_y.sql", "last/002_x.sql"],
  ])("accepts the rest of a migration after %s is applied", (paths) =>
    Effect.gen(function* () {
      const steps = (yield* cases(
        "ALTER TABLE t ADD COLUMN y UInt8",
        "ALTER TABLE t ADD COLUMN x String DEFAULT dictGet('d', 'name', 1)",
      )).map((s, i) => ({ ...s, path: paths[i - 3] ?? s.path }));
      const replay = yield* openReplay();
      const error: any = yield* Effect.flip(
        replay.checked(steps, steps.slice(3)),
      );
      expect(error.path).toBe(paths[1]);
      yield* replay.checked(steps, steps.slice(4));
    }).pipe(Effect.scoped),
  );

  it.effect("checks a dictionary again that was dropped and created", () =>
    Effect.gen(function* () {
      const view =
        "CREATE VIEW v AS SELECT dictGet('d', 'name', 1) AS x FROM t";
      const steps = yield* cases(view, "DROP VIEW v", drop, d, view);
      const replay = yield* openReplay();
      yield* replay.checked(steps.slice(0, -1), []);
      const error: any = yield* Effect.flip(
        replay.checked(steps, steps.slice(-1)),
      );
      expect(error.path).toBe(steps.at(-1)!.path);
      expect(error.reason).toMatch(refusal);
      expect((yield* replay.early(steps)).map(({ path }) => path)).toEqual([
        steps[3]!.path,
        steps.at(-1)!.path,
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("stops if it cannot tell which dictionaries are loaded", () =>
    Effect.gen(function* () {
      const { chdb } = Database;
      const failure = new DatabaseError({ operation: "query", cause: "" });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          Database.chdb = chdb;
        }),
      );
      const steps = yield* cases(byName);
      // Before and after the last of the four statements.
      for (const failing of [7, 8]) {
        let reads = 0;
        Database.chdb = Layer.effect(Database)(
          Effect.map(Database, (db) => ({
            ...db,
            rows: (sql, bindings) =>
              Effect.suspend(() =>
                sql.includes("system.dictionaries") && ++reads === failing
                  ? Effect.fail(failure)
                  : db.rows(sql, bindings),
              ),
          })),
        ).pipe(Layer.provide(chdb));
        const error = yield* Effect.flip(
          Effect.scoped(
            Effect.flatMap(openReplay(), (replay) => replay.at(steps)),
          ),
        );
        expect(reads).toBe(failing);
        expect(error).toMatchObject({
          path: steps.at(-1)!.path,
          reason: "Schema replay cannot read the state of dictionaries.",
        });
      }
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the exact definition", () =>
    Effect.gen(function* () {
      const replay = yield* openReplay();
      const state = yield* replay.at(yield* history([src, d, pg]));
      expect(state.map((t) => [t.name, t.engine, t.sql])).toEqual([
        [
          "d",
          "Dictionary",
          "CREATE DICTIONARY d (`id` UInt64, `name` String) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'src')) LIFETIME(MIN 0 MAX 300) LAYOUT(HASHED());",
        ],
        [
          "pg",
          "Dictionary",
          "CREATE DICTIONARY pg (`id` UInt64, `name` String) PRIMARY KEY id SOURCE(POSTGRESQL(NAME pg_users TABLE 'users')) LIFETIME(MIN 0 MAX 300) LAYOUT(HASHED());",
        ],
        ["src", "MergeTree", expect.any(String)],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("never contacts a source in local analysis", () =>
    Effect.gen(function* () {
      const steps = yield* history([src, d, pg]);
      const rows = yield* Effect.gen(function* () {
        return yield* (yield* AnalysisEngine).rows(
          "DESCRIBE (SELECT * FROM pg)",
          {},
        );
      }).pipe(Effect.provide(localAnalysis(steps)));
      expect(rows).toMatchObject([
        { name: "id", type: "UInt64" },
        { name: "name", type: "String" },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("generation leaves them alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = join(yield* fs.makeTempDirectoryScoped(), "migrations");
      const write = Effect.fnUntraced(function* (path: string, sql: string) {
        const file = join(dirname(root), path);
        yield* fs.makeDirectory(dirname(file), { recursive: true });
        yield* fs.writeFileString(file, sql);
      });
      yield* write(
        "migrations/.clickbox.json",
        JSON.stringify({ id: "11111111-1111-4111-8111-111111111111" }),
      );
      yield* write(
        "migrations/20260101000000_a/migration.sql",
        `${src};\n${d};`,
      );
      yield* write("schema/src.sql", src);
      expect(yield* checkDesired(root, yield* load(root))).toBe(true);
      const same = yield* generate(root, "same", {});
      expect(same).toMatchObject({ sql: [], path: null });
      expect(same.risks).toEqual([
        "Clickbox does not generate changes to dictionaries yet, and leaves these from your migrations as they are: d.",
      ]);

      const indexed = src.replace(
        "e UInt8 EPHEMERAL",
        "e UInt8 EPHEMERAL, INDEX source (lower(name)) TYPE bloom_filter GRANULARITY 1",
      );
      yield* write("schema/src.sql", indexed);
      expect(
        (yield* generate(root, "index", { preview: true })).sql.join(),
      ).toContain("ADD INDEX source");

      yield* write(
        "schema/src.sql",
        src.replace("n UInt8", "n UInt8, m UInt8"),
      );
      const { path } = yield* generate(root, "add", {});
      expect(yield* fs.readFileString(path!)).toBe(
        "ALTER TABLE src ADD COLUMN m UInt8 AFTER n;\n",
      );

      const fails = (reason: string, revert?: string, dropTable?: string[]) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(
            generate(
              root,
              revert ?? "change",
              { destructive: true, dropTable, preview: true },
              !!revert,
            ),
          );
          expect(String((error as Error).message)).toContain(reason);
        });
      yield* write(
        "schema/src.sql",
        src.replace("name String, n", "m UInt8, n"),
      );
      yield* fails(reads("src.name"));
      yield* write(
        "schema/src.sql",
        "CREATE TABLE other (id UInt8) ENGINE=Memory",
      );
      yield* fails(reads("src"), undefined, ["src"]);
      yield* write("schema/src.sql", `${src};\n${d}`);
      yield* fails("Clickbox cannot read dictionaries from schema/ yet.");
      yield* write("schema/src.sql", `${src};\n${plainView}`);
      yield* fails(
        "Clickbox cannot read dictGet and dictHas from schema/ yet.",
      );
      // Without this, generate would propose to drop the view.
      yield* write(
        "schema/src.sql",
        src.replace("n UInt8", "n UInt8, m UInt8"),
      );
      yield* write("migrations/20260102000000_v/migration.sql", plainView);
      const reason = "cannot compare your migrations with schema/ yet";
      yield* fails(reason);
      expect(
        String(yield* Effect.flip(checkDesired(root, yield* load(root)))),
      ).toContain(reason);
      yield* write("migrations/20260103000000_w/migration.sql", "DROP VIEW v");
      expect(yield* checkDesired(root, yield* load(root))).toBe(true);
      // These are only names.
      const named =
        "CREATE TABLE dictHas (dictGet UInt8) ENGINE=MergeTree ORDER BY dictGet";
      yield* write("migrations/20260104000000_n/migration.sql", named);
      yield* write("schema/named.sql", named);
      expect(yield* checkDesired(root, yield* load(root))).toBe(true);
      yield* fails(
        "Clickbox cannot revert a migration with a dictionary yet.",
        "20260101000000_a",
      );
    }).pipe(Effect.scoped),
  );
});
