import { dirname, join } from "node:path";
import { platform } from "@clickbox/core/platform";
import { classifyMigration } from "@clickbox/core/lexer";
import { AnalysisEngine } from "@clickbox/core";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem } from "effect";
import { checkDesired, generate } from "../src/generate.ts";
import { localAnalysis } from "../src/local.ts";
import { classify } from "../src/model.ts";
import { review } from "../src/review.ts";
import { openReplay } from "../src/schema.ts";
import { load } from "../src/source.ts";
import { validateDeployment } from "../src/validate.ts";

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
    "A view cannot use the dictionary d yet.",
  ],
  [
    "a materialized view that reads it",
    [
      src,
      d,
      "CREATE TABLE o (id UInt64) ENGINE=MergeTree ORDER BY id",
      "CREATE MATERIALIZED VIEW mv TO o AS SELECT src.id AS id FROM src INNER JOIN d ON d.id = src.id",
    ],
    "A view cannot use the dictionary d yet.",
  ],
  [
    "dictGet in a default",
    [
      src,
      d,
      "ALTER TABLE src ADD COLUMN x String DEFAULT dictGet('d', 'name', id)",
    ],
    "function dictGet",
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

it.layer(platform, { excludeTestServices: true })("replay", (it) => {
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
      yield* fails(
        "Clickbox cannot revert a migration with a dictionary yet.",
        "20260101000000_a",
      );
    }).pipe(Effect.scoped),
  );
});
