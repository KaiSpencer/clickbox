import { dirname, join } from "node:path";
import { platform } from "@clickbox/core/platform";
import { classifyMigration } from "@clickbox/core/lexer";
import { AnalysisEngine, Database, DatabaseError } from "@clickbox/core";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem, Layer } from "effect";
import { changes } from "../src/changes.ts";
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
const replace = (sql: string) => sql.replace("CREATE", "CREATE OR REPLACE");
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
  ["a replacement", [src, replace(d), replace(d), drop], true],
  [
    "a replacement of a table",
    [src, "CREATE TABLE d (id UInt64) ENGINE=Memory", replace(d)],
    "d already exists at this point.",
  ],
  [
    "a replacement of a view",
    [src, "CREATE VIEW d AS SELECT id FROM src", replace(d)],
    "d already exists at this point.",
  ],
  [
    "the old source after a replacement",
    [
      src,
      src.replace("src", "other"),
      d,
      replace(d).replace("'src'", "'other'"),
      "DROP TABLE src",
    ],
    true,
  ],
  [
    "the new source after a replacement",
    [
      src,
      src.replace("src", "other"),
      d,
      replace(d).replace("'src'", "'other'"),
      "DROP TABLE other",
    ],
    reads("other"),
  ],
  [
    "a replacement that reads what uses it",
    [
      src,
      d,
      t,
      byName,
      replace(dictionary("d", "CLICKHOUSE(TABLE 't')", "x String")),
    ],
    "A default of t uses the dictionary d, directly or through another table, so the dictionary cannot read t.",
  ],
  [
    "the same through another dictionary",
    [
      src,
      d,
      t,
      byName,
      dictionary("e", "CLICKHOUSE(TABLE 't')", "x String"),
      "CREATE TABLE w (id UInt64, name String DEFAULT dictGet('e', 'x', id)) ENGINE=MergeTree ORDER BY id",
      replace(d).replace("'src'", "'w'"),
    ],
    "A default of w uses the dictionary d, directly or through another table",
  ],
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

  const o = "CREATE TABLE o (id UInt64, x String) ENGINE=MergeTree ORDER BY id";
  const both = dictionary(
    "d",
    "CLICKHOUSE(TABLE 'src')",
    "name String, n UInt8",
  );
  const refuses = (by: string, why: string) =>
    `Dictionary d is used by ${by}, and ${why}`;
  const column = "the DEFAULT expression of t.x";
  const gone = "the new definition has no attribute name";
  const asN = d.replace("name String", "n UInt8");
  const complex = (sql: string) => sql.replace("HASHED", "COMPLEX_KEY_HASHED");
  const key = "the new definition has another key, range or kind of layout";
  it.effect.each<readonly [string, readonly string[], true | string]>([
    [
      "what nobody uses, and the rest of the definition",
      [
        both,
        byName,
        plainView,
        mv,
        replace(d),
        replace(both.replace("name String", "name String DEFAULT 'x'"))
          .replace("HASHED", "FLAT")
          .replace("n UInt8", "n INT")
          .replace("300", "1"),
      ],
      true,
    ],
    // INT is Int32.
    [
      "another name of the same type",
      [
        both.replace("UInt8", "INT"),
        byName.replace("'name'", "'n'"),
        replace(both.replace("UInt8", "Int32")).replace("300", "1"),
      ],
      true,
    ],
    [
      "an attribute of a default",
      [d, byName, replace(asN)],
      refuses(column, gone),
    ],
    [
      "one of a view",
      [d, plainView, replace(asN)],
      refuses("the view v", gone),
    ],
    [
      "one of a materialized view",
      [d, mv, replace(asN)],
      refuses("the view mv", gone),
    ],
    [
      "a type",
      [d, byName, replace(d.replace("name String", "name Nullable(String)"))],
      refuses(
        column,
        "its attribute name changes from String to Nullable(String)",
      ),
    ],
    [
      "the key, also for dictHas",
      [
        complex(d),
        "ALTER TABLE t ADD COLUMN x UInt8 DEFAULT dictHas('d', id)",
        replace(complex(d)).replace("id UInt64", "id UInt32"),
      ],
      refuses(column, key),
    ],
    // ClickHouse always reads it as UInt64 there.
    [
      "the key of a simple layout",
      [d, byName, replace(d).replace("id UInt64", "id UInt32")],
      true,
    ],
    [
      "the kind of layout",
      [d, plainView, replace(d).replace("HASHED", "COMPLEX_KEY_HASHED")],
      refuses("the view v", key),
    ],
    [
      "an attribute after its last use is gone",
      [
        d,
        byName,
        plainView,
        "ALTER TABLE t DROP COLUMN x",
        "DROP VIEW v",
        replace(asN),
      ],
      true,
    ],
    ["an attribute after DROP and CREATE", [d, drop, asN], true],
  ])("compares both definitions: %s", ([, statements, expected]) =>
    Effect.gen(function* () {
      const replay = yield* openReplay();
      const steps = yield* history([
        src,
        t,
        "CREATE TABLE o (x String) ENGINE=Memory",
        ...statements,
      ]);
      const result = yield* Effect.result(replay.at(steps));
      const failed: any =
        result._tag === "Failure" ? result.failure : undefined;
      if (expected === true) expect(failed).toBe(undefined);
      else expect(String(failed?.reason)).toContain(expected);
    }).pipe(Effect.scoped),
  );

  it.effect("still needs the rows of a dictionary after a replacement", () =>
    Effect.gen(function* () {
      const folded =
        "ALTER TABLE t ADD COLUMN x String DEFAULT dictGet('d', 'name', fixed)";
      const steps = yield* history([
        ...setup,
        d,
        folded,
        replace(d),
        folded.replace(" x ", " y "),
        "ALTER TABLE t ADD COLUMN z UInt8",
      ]);
      const replay = yield* openReplay();
      const applied = steps.length - 3;
      yield* replay.checked(steps, steps.slice(applied));
      // One that is not applied is refused as before.
      const error: any = yield* Effect.flip(
        replay.at(steps, steps.slice(applied - 1)),
      );
      expect(error.path).toBe(steps[applied - 1]!.path);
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

  it.effect("checks a lookup again that comes from another file now", () =>
    Effect.gen(function* () {
      const applied = yield* cases(refused[0]!);
      const moved = applied.map((s) => ({ ...s, path: "new/" + s.path }));
      const replay = yield* openReplay();
      yield* replay.at(applied);
      const error: any = yield* Effect.flip(replay.at(moved, moved));
      expect(error.path).toBe(moved.at(-1)!.path);
      expect(error.reason).toMatch(refusal);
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

  // A project whose migrations and schema/ are these.
  const saved = Effect.fnUntraced(function* (
    migrations: readonly string[],
    files: Record<string, string>,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const root = join(dir, "migrations");
    const write = Effect.fnUntraced(function* (path: string, sql: string) {
      const file = join(dir, path);
      yield* fs.makeDirectory(dirname(file), { recursive: true });
      yield* fs.writeFileString(file, sql);
    });
    yield* write(
      "migrations/.clickbox.json",
      JSON.stringify({ id: "11111111-1111-4111-8111-111111111111" }),
    );
    yield* write(
      "migrations/20260101000000_a/migration.sql",
      migrations.join(";\n"),
    );
    const schema = Effect.fnUntraced(function* (files: Record<string, string>) {
      yield* fs.remove(join(dir, "schema"), { recursive: true, force: true });
      for (const [name, sql] of Object.entries(files))
        yield* write(`schema/${name}.sql`, sql);
    });
    yield* schema(files);
    const check = Effect.flatMap(load(root), (steps) =>
      checkDesired(root, steps),
    );
    // What the statements do, without their details.
    const plan = (options: Parameters<typeof generate>[2] = {}) =>
      Effect.map(generate(root, "next", { preview: true, ...options }), (r) =>
        r.sql.map(
          (sql) =>
            /^(CREATE (?:OR REPLACE )?(?:MATERIALIZED )?\w+ \w+|DROP \w+ \w+|ALTER TABLE \w+ \w+ \w+(?: \w+)?)/.exec(
              sql,
            )?.[0] ?? sql,
        ),
      );
    const fails = <A>(run: Effect.Effect<A, unknown, any>) =>
      Effect.map(Effect.flip<unknown, unknown, any>(run), (error) =>
        String((error as Error).message),
      );
    return { fs, root, write, schema, check, plan, fails };
  });
  const reading = (name: string, table: string, column = "name") =>
    dictionary(name, `CLICKHOUSE(TABLE '${table}')`, `${column} String`);
  const using = (name: string, table = "t") =>
    `CREATE TABLE ${table} (id UInt64, x String DEFAULT dictGet('${name}', 'name', id)) ENGINE=MergeTree ORDER BY id`;

  it.effect("generates dictionaries and what uses them from schema/", () =>
    Effect.gen(function* () {
      const empty = "CREATE TABLE z (id UInt64) ENGINE=MergeTree ORDER BY id";
      // The names sort in the wrong order.
      const files = {
        z: empty,
        a: using("d"),
        b: plainView,
        c: "CREATE MATERIALIZED VIEW mv TO o AS SELECT id, dictGet('d', 'name', id) AS x FROM src",
        d,
        e: o,
        f: src,
      };
      const p = yield* saved([empty], files);
      expect(yield* p.plan()).toEqual([
        "CREATE TABLE o",
        "CREATE TABLE src",
        "CREATE DICTIONARY d",
        "CREATE TABLE t",
        "CREATE VIEW v",
        "CREATE MATERIALIZED VIEW mv",
      ]);
      const { path } = yield* generate(p.root, "all", {});
      expect(yield* p.fs.readFileString(path!)).toContain(
        "SOURCE(CLICKHOUSE(TABLE 'src'))",
      );
      expect(yield* p.check).toBe(true);
      expect(yield* p.plan()).toEqual([]);

      yield* p.schema({ z: empty, a: t, e: o, f: src });
      expect(yield* p.fails(p.plan())).toMatch(
        /create the dictionary d, but schema\/ has no file for it\. .*--drop-dictionary d .*\nCREATE DICTIONARY d /s,
      );
      expect(yield* p.fails(p.check)).toMatch(/schema\/ has no file for it/);
      const views = { dropView: ["v", "mv"], destructive: true };
      expect(yield* p.plan({ dropDictionary: ["d"], ...views })).toEqual([
        "DROP VIEW mv",
        "DROP VIEW v",
        "ALTER TABLE t DROP COLUMN x",
        "DROP DICTIONARY d",
      ]);
      expect(
        yield* p.fails(p.plan({ dropDictionary: ["d", "other"], ...views })),
      ).toMatch(/Unused .*dictionary drop hints/);
    }).pipe(Effect.scoped),
  );

  it.effect("changes tables around dictionaries", () =>
    Effect.gen(function* () {
      const wide = src.replace("n UInt8", "n UInt8, code String");
      const plain = [
        "CREATE TABLE a (id UInt64) ENGINE=MergeTree ORDER BY id",
        src,
        t,
      ];
      const p = yield* saved(plain, {});
      // The new column, the dictionary that reads it, the default that uses that.
      yield* p.schema({
        a: using("d", "a").replace("'name'", "'code'"),
        d: reading("d", "src", "code"),
        src: wide,
        t,
      });
      expect(yield* p.plan()).toEqual([
        "ALTER TABLE src ADD COLUMN code",
        "CREATE DICTIONARY d",
        "ALTER TABLE a ADD COLUMN x",
      ]);
      // And back.
      yield* generate(p.root, "there", {});
      yield* p.schema({ a: plain[0]!, src, t });
      const drop = { dropDictionary: ["d"], destructive: true };
      expect(yield* p.plan(drop)).toEqual([
        "ALTER TABLE a DROP COLUMN x",
        "DROP DICTIONARY d",
        "ALTER TABLE src DROP COLUMN code",
      ]);
      yield* p.schema({ a: plain[0]!, t });
      expect(yield* p.plan({ ...drop, dropTable: ["src"] })).toEqual([
        "ALTER TABLE a DROP COLUMN x",
        "DROP DICTIONARY d",
        "DROP TABLE src",
      ]);
      // Without a new or a dropped one, the order of the tables stays.
      yield* p.schema({
        a: using("d", "a")
          .replace("'name'", "'code'")
          .replace("id UInt64,", "id UInt64, m UInt8,"),
        d: reading("d", "src", "code"),
        src: wide.replace("n UInt8", "n UInt8, m UInt8"),
        t: t.replace("id UInt64", "id UInt64, m UInt8"),
      });
      expect(yield* p.plan()).toEqual([
        "ALTER TABLE a ADD COLUMN m",
        "ALTER TABLE src ADD COLUMN m",
        "ALTER TABLE t ADD COLUMN m",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("orders changes through several dictionaries", () =>
    Effect.gen(function* () {
      const plain = (name: string) => t.replace(" t ", ` ${name} `);
      const p = yield* saved(
        [
          plain("b"),
          src,
          o.replace("x String", "name String"),
          d,
          using("d", "z"),
          "CREATE VIEW v AS SELECT dictGet('d', 'name', id) AS x FROM o",
        ],
        {},
      );
      const files = {
        b: using("e", "b").replace("'name'", "'code'"),
        o: o.replace("x String", "name String"),
        src: src.replace("name String", "code String"),
        z: using("f", "z").replace("x String", "y String"),
        v: "CREATE VIEW v AS SELECT id FROM o",
        e: reading("e", "src", "code"),
      };
      const options = {
        dropDictionary: ["d"],
        destructive: true,
        noRename: true,
      };
      yield* p.schema({ ...files, f: reading("f", "o") });
      expect(yield* p.plan(options)).toEqual([
        "DROP VIEW v",
        "CREATE DICTIONARY f",
        "ALTER TABLE z DROP COLUMN x",
        "ALTER TABLE z ADD COLUMN y",
        "DROP DICTIONARY d",
        "ALTER TABLE src DROP COLUMN name",
        "ALTER TABLE src ADD COLUMN code",
        "CREATE DICTIONARY e",
        "ALTER TABLE b ADD COLUMN x",
        "CREATE VIEW v",
      ]);
      // Now z would have to change both before src and after it.
      yield* p.schema({
        ...files,
        z: files.z.replace("'name'", "'code'"),
        f: reading("f", "src", "code"),
      });
      expect(yield* p.fails(p.plan(options))).toMatch(
        /src.*: Clickbox cannot put these changes in an order that works/,
      );
      // No caller of this can drop one that nobody named.
      const steps = yield* history([src, d]);
      const replay = yield* openReplay();
      const before = yield* replay.at(steps);
      expect(yield* p.fails(changes(before, before.slice(1), {}))).toMatch(
        /Refusing automatic dictionary deletion/,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("creates a dictionary after its table is renamed", () =>
    Effect.gen(function* () {
      const o2 = o.replace("x String", "name String");
      const p = yield* saved([src, o2, d, using("d", "z")], {});
      const files = {
        dst: src.replace(" src ", " dst "),
        o: o2,
        e: reading("e", "dst"),
      };
      const options = {
        renameTable: ["src=dst"],
        dropDictionary: ["d"],
        noRename: true,
        destructive: true,
      };
      const z = using("f", "z").replace("x String", "y String");
      yield* p.schema({
        ...files,
        z,
        a: using("e", "a"),
        f: reading("f", "o"),
      });
      expect(yield* p.plan(options)).toEqual([
        "CREATE DICTIONARY f",
        "ALTER TABLE z DROP COLUMN x",
        "ALTER TABLE z ADD COLUMN y",
        "DROP DICTIONARY d",
        "RENAME TABLE src TO dst;",
        "CREATE DICTIONARY e",
        "CREATE TABLE a",
      ]);
      // d has to go before the rename, and z needs e before that.
      yield* p.schema({ ...files, z: z.replace("'f'", "'e'") });
      expect(yield* p.fails(p.plan(options))).toMatch(
        /Clickbox cannot put these changes in an order that works/,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("replaces one dictionary by another with a new name", () =>
    Effect.gen(function* () {
      const mv2 = mv.replace("SELECT", "SELECT id,");
      const p = yield* saved([src, o, d, plainView, mv2], {});
      const e = d.replace(" d ", " e ");
      const other = (sql: string) => sql.replaceAll("'d'", "'e'");
      yield* p.schema({ src, o, e, v: other(plainView), mv: other(mv2) });
      expect(yield* p.plan({ dropDictionary: ["d"], preserve: true })).toEqual([
        "CREATE DICTIONARY e",
        "ALTER TABLE mv MODIFY QUERY SELECT",
        "CREATE OR REPLACE VIEW v",
        "DROP DICTIONARY d",
      ]);
      yield* generate(p.root, "swap", {
        dropDictionary: ["d"],
        preserve: true,
        destructive: true,
      });
      expect(yield* p.check).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("replaces a dictionary that changes", () =>
    Effect.gen(function* () {
      const mv2 = mv.replace("SELECT", "SELECT id,");
      const wide = src.replace("n UInt8", "n UInt8, code String");
      const files = { src, o, t: using("d"), d, v: plainView, mv: mv2 };
      const p = yield* saved([src, o, d, using("d"), plainView, mv2], files);
      const plan = (changed: Record<string, string>, options = {}) =>
        Effect.andThen(
          p.schema({ ...files, ...changed }),
          p.plan({
            destructive: true,
            preserve: true,
            noRename: true,
            ...options,
          }),
        );
      const REPLACE = "CREATE OR REPLACE DICTIONARY d";
      // Nothing depends on this, and migrate check names the way.
      expect(yield* plan({ d: d.replace("HASHED", "FLAT") })).toEqual([
        REPLACE,
      ]);
      expect(yield* p.fails(p.check)).toMatch(
        /^d: Desired schema differs.*migrate generate/s,
      );
      // A new column, the attribute that reads it, and what uses that.
      const coded = d.replace("name String", "name String, code String");
      const code = (sql: string) => sql.replace("'name'", "'code'");
      expect(
        yield* plan({
          src: wide,
          d: coded,
          t: code(using("d")).replace("x String", "y String"),
          v: code(plainView),
          mv: code(mv2),
        }),
      ).toEqual([
        "ALTER TABLE src ADD COLUMN code",
        REPLACE,
        "ALTER TABLE t DROP COLUMN x",
        "ALTER TABLE t ADD COLUMN y",
        "ALTER TABLE mv MODIFY QUERY SELECT",
        "CREATE OR REPLACE VIEW v",
      ]);
      // An attribute that goes away, with its column.
      const plain = { t, v: "CREATE VIEW v AS SELECT id FROM src" };
      const less = {
        ...plain,
        mv: "CREATE MATERIALIZED VIEW mv TO o AS SELECT id, 'x' AS x FROM src",
        d: d.replace("name String", "n UInt8"),
      };
      expect(yield* plan(less)).toEqual([
        "ALTER TABLE t DROP COLUMN x",
        "ALTER TABLE mv MODIFY QUERY SELECT",
        "CREATE OR REPLACE VIEW v",
        REPLACE,
      ]);
      // Before the old column changes its type, and after a new one does.
      const [slim, both8] = ["", ", n UInt8"].map((n) =>
        d.replace("name String", "name String" + n),
      ) as [string, string];
      const n16 = src.replace("n UInt8", "n UInt16");
      const q = yield* saved([src, both8], { src: n16, d: slim });
      expect(yield* q.plan({ destructive: true, rewrite: true })).toEqual([
        REPLACE,
        "ALTER TABLE src MODIFY COLUMN n",
      ]);
      const r = yield* saved([src, slim], {
        src: n16,
        d: both8.replace("n UInt8", "n UInt16"),
      });
      expect(yield* r.plan({ destructive: true, rewrite: true })).toEqual([
        "ALTER TABLE src MODIFY COLUMN n",
        REPLACE,
      ]);
      // The view has to go first if the dictionary cannot go last.
      const next = {
        ...plain,
        mv: "CREATE MATERIALIZED VIEW mv2 TO o AS SELECT id, 'x' AS x FROM src",
        d: less.d,
        src: src.replace("name String, ", ""),
      };
      expect(yield* plan(next, { dropView: ["mv"] })).toEqual([
        "DROP VIEW mv",
        "DROP VIEW v",
        "ALTER TABLE t DROP COLUMN x",
        REPLACE,
        "ALTER TABLE src DROP COLUMN name",
        "CREATE VIEW v",
        "CREATE MATERIALIZED VIEW mv2",
      ]);
      // Another table, and the old one goes.
      const other = src.replace(" src ", " other ");
      const from = (sql: string) => sql.replace("FROM src", "FROM other");
      expect(
        yield* plan(
          {
            src: other,
            d: reading("d", "other"),
            v: from(plainView),
            mv: from(mv2),
          },
          { dropTable: ["src"] },
        ),
      ).toEqual([
        "DROP VIEW mv",
        "DROP VIEW v",
        "CREATE TABLE other",
        REPLACE,
        "DROP TABLE src",
        "CREATE VIEW v",
        "CREATE MATERIALIZED VIEW mv",
      ]);
      // t would have to change both before and after it.
      const both = {
        src: wide,
        d: d.replace("name", "code"),
        t: code(using("d")).replace("x String", "y String"),
        v: plain.v,
        mv: less.mv,
      };
      expect(yield* p.fails(plan(both))).toMatch(
        /t.*: Clickbox cannot put these changes in an order that works/,
      );
      expect(
        yield* p.fails(
          plan(
            {
              src: other,
              d: reading("d", "other"),
              v: from(plainView),
              mv: from(mv2),
            },
            { renameTable: ["src=other"] },
          ),
        ),
      ).toMatch(/reads src, which is renamed.*by hand/);
      // A use that stays.
      expect(yield* p.fails(plan({ d: less.d }))).toMatch(
        /has no attribute name|no attribute name/,
      );
      expect(yield* p.fails(plan({ d: complex(d) }))).toMatch(
        /used by .* the new definition has another key/,
      );
      yield* plan({ d: d.replace("HASHED", "FLAT") });
      yield* generate(p.root, "flat", {});
      expect(yield* p.check).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses what it cannot do with schema/", () =>
    Effect.gen(function* () {
      const p = yield* saved([src, d, using("d")], {});
      const files = { src, d, t: using("d") };
      const refuses = (
        files: Record<string, string>,
        reason: RegExp,
        options?: Parameters<typeof generate>[2],
      ) =>
        Effect.gen(function* () {
          yield* p.schema(files);
          expect(yield* p.fails(p.plan(options))).toMatch(reason);
        });
      yield* refuses(
        { src, t: using("d") },
        /t\.sql: t uses the dictionary d, which schema\/ does not define/,
      );
      yield* refuses(
        { d, t: using("d") },
        /d\.sql: Dictionary d reads src, which schema\/ does not define/,
      );
      yield* refuses(
        { ...files, src: src.replace("name String, ", "") },
        /reads src\.name|cannot read|not a column/,
      );
      yield* refuses(
        {
          ...files,
          d: "CREATE TABLE d (id UInt64) ENGINE=MergeTree ORDER BY id",
        },
        /t uses the dictionary d/,
      );
      yield* refuses(
        {
          ...files,
          w: plainView.replace(
            "dictGet('d', 'name', id)",
            "dictGet('d', 'name', 1)",
          ),
        },
        /already needs the rows of the dictionary d/,
      );
      yield* refuses(
        { ...files, d: `${d};\n${d}` },
        /Duplicate definition for d/,
      );
    }).pipe(Effect.scoped),
  );

  // Reverts the migration with this number.
  const undoing = Effect.fnUntraced(function* (migrations: readonly string[]) {
    const p = yield* saved([migrations[0]!], {});
    for (const [i, sql] of migrations.slice(1).entries())
      yield* p.write(`migrations/2026010${i + 2}000000_m/migration.sql`, sql);
    return {
      ...p,
      undo: (n: number, options: Parameters<typeof generate>[2] = {}) =>
        Effect.map(
          generate(
            p.root,
            `2026010${n}000000_${n === 1 ? "a" : "m"}`,
            { preview: true, ...options },
            true,
          ),
          (r) => r.sql,
        ),
    };
  });
  it.effect("reverts one statement for a dictionary", () =>
    Effect.gen(function* () {
      const was = expect.stringMatching(
        /^CREATE OR REPLACE DICTIONARY d .*TABLE 'src'.*LIFETIME\(MIN 0 MAX 300\)/s,
      );
      const created = yield* undoing([src, d]);
      expect(yield* created.fails(created.undo(2))).toMatch(
        /^d: Refusing automatic dictionary deletion\. Specify --drop-dictionary/,
      );
      const drop = { dropDictionary: ["d"] };
      expect(yield* created.undo(2, drop)).toEqual(["DROP DICTIONARY d;"]);
      const replaced = yield* undoing([
        `${src};\n${d}`,
        replace(d).replace("300", "400"),
      ]);
      expect(yield* replaced.undo(2)).toEqual([was]);
      const dropped = yield* undoing([`${src};\n${d}`, "DROP DICTIONARY d"]);
      expect(yield* dropped.undo(2)).toEqual([
        expect.stringMatching(/^CREATE DICTIONARY d .*TABLE 'src'/s),
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("does not revert what a later migration needs", () =>
    Effect.gen(function* () {
      const coded = replace(d).replace("name String", "name String, n UInt8");
      const later =
        "CREATE TABLE t (id UInt64, x UInt8 DEFAULT dictGet('d', 'n', id)) ENGINE=MergeTree ORDER BY id";
      const added = yield* undoing([`${src};\n${d}`, coded, later]);
      expect(yield* added.fails(added.undo(2))).toMatch(
        /^20260103000000_m\S*: Cannot revert 20260102000000_m, because this later statement for t needs it\. Dictionary d has no attribute n\./,
      );
      const created = yield* undoing([src, d, using("d")]);
      expect(
        yield* created.fails(created.undo(2, { dropDictionary: ["d"] })),
      ).toMatch(/later statement for t needs it\. No dictionary d exists/);
      // The old definition has the attribute too, with another type.
      const retyped = yield* undoing([
        `${src};\n${d.replace("name String", "n String")}`,
        coded.replace("name String, ", ""),
        later.replace("x UInt8", "x String"),
      ]);
      expect(yield* retyped.fails(retyped.undo(2))).toMatch(
        /because t uses the dictionary d, and its attribute n would change from UInt8 to String/,
      );
      // The query of the view stays the same, and it would return another type.
      const old = `${src};\n${d.replace("name String", "n String")}`;
      const next = coded.replace("name String, ", "");
      const view =
        "CREATE VIEW v AS SELECT id, dictGet('d', 'n', id) AS n FROM src";
      const viewed = yield* undoing([old, next, view]);
      expect(yield* viewed.fails(viewed.undo(2))).toMatch(
        /Cannot revert 20260102000000_m, because v uses the dictionary d, and its attribute n would change from UInt8 to String/,
      );
      // The same if the kind of layout changes back.
      const keyed = yield* undoing([
        `${src};\n${d}`,
        replace(d).replace("HASHED", "COMPLEX_KEY_HASHED"),
        plainView,
      ]);
      expect(yield* keyed.fails(keyed.undo(2))).toMatch(
        /because v uses the dictionary d, and its key, range or kind of layout would change/,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("reverts tables, views and dictionaries together", () =>
    Effect.gen(function* () {
      const coded = (sql: string) => sql.replace("'name'", "'code'");
      const more = replace(d).replace(
        "name String",
        "name String, code String",
      );
      const short = (sql: readonly string[]) =>
        sql.map((s) => /^[A-Z ]+ \w+/.exec(s)![0]);
      const views = `${coded(plainView)};
CREATE MATERIALIZED VIEW mv TO o AS SELECT id, dictGet('e', 'x', id) AS x FROM src`;
      const e = dictionary("e", "CLICKHOUSE(TABLE 'o')", "x String");
      const tables = yield* undoing([
        `${src};\n${o};\n${d}`,
        `ALTER TABLE src ADD COLUMN code String;
${more};
${coded(using("d"))};
${e.replace("'o'", "'t'")};
${views}`,
      ]);
      const options = {
        dropView: ["v", "mv"],
        dropDictionary: ["e"],
        destructive: true,
      };
      expect(
        short(yield* tables.undo(2, { ...options, dropTable: ["t"] })),
      ).toEqual([
        "DROP VIEW mv",
        "DROP VIEW v",
        "DROP DICTIONARY e",
        "DROP TABLE t",
        "CREATE OR REPLACE DICTIONARY d",
        "ALTER TABLE src",
      ]);

      // Without a dropped table or column, a revert can be reverted too.
      const p = yield* undoing([
        `${src.replace("name String", "name String, code String")};\n${o};\n${d}`,
        `${more};\n${e};\n${views}`,
      ]);
      expect(short(yield* p.undo(2, { ...options, preview: false }))).toEqual([
        "DROP VIEW mv",
        "DROP VIEW v",
        "DROP DICTIONARY e",
        "CREATE OR REPLACE DICTIONARY d",
      ]);
      const names = yield* p.fs.readDirectory(p.root);
      const revert = names.find((name) => name.includes("_revert_"))!;
      const { sql } = yield* generate(p.root, revert, { preview: true }, true);
      expect(short(sql)).toEqual([
        "CREATE OR REPLACE DICTIONARY d",
        "CREATE DICTIONARY e",
        "CREATE VIEW v",
        "CREATE MATERIALIZED VIEW mv",
      ]);
      expect(sql[0]).toContain("`code` String");
    }).pipe(Effect.scoped),
  );

  it.effect("never shows the credentials of a file in schema/", () =>
    Effect.gen(function* () {
      const p = yield* saved([src], {});
      for (const secret of [
        "POSTGRESQL(HOST 'h' PORT 5432 USER 'u' PASSWORD 'TOPSECRET' DB 'x' TABLE 'y')",
        "CLICKHOUSE(TABLE 'src' PASSWORD 'TOPSECRET')",
        "HTTP(URL 'https://TOPSECRET@example.com' FORMAT 'CSV')",
        "MYSQL(NAME c PASSWORD 'TOPSECRET",
      ]) {
        yield* p.schema({ src, d: dictionary("d", secret) });
        for (const run of [p.plan(), p.check]) {
          const error = yield* Effect.flip<unknown, unknown, any>(run);
          expect(JSON.stringify(error) + String(error)).not.toContain(
            "TOPSECRET",
          );
          expect(String(error)).toContain("d.sql");
        }
      }
    }).pipe(Effect.scoped),
  );
});
