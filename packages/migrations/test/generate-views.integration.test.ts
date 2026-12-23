import { expect, it } from "@effect/vitest";
import { Effect, FileSystem } from "effect";
import { platform } from "@clickbox/core/platform";
import { join } from "node:path";
import type { Options } from "../src/changes.ts";
import { generate } from "../src/generate.ts";

const t = (columns = "id UInt32, a UInt8, b String") =>
  `CREATE TABLE t (${columns}) ENGINE=MergeTree ORDER BY id`;
const u = "CREATE TABLE u (id UInt32, c UInt8) ENGINE=MergeTree ORDER BY id";
const v = "CREATE VIEW v AS SELECT id, a FROM t";
const again = v.replace("CREATE", "CREATE OR REPLACE");
const wide = t("id UInt32, a UInt32, b String");
const longer = t("id UInt32, a UInt8, b String, n UInt8");
const star = "CREATE VIEW v AS SELECT * FROM t";
// It sorts before the view that it reads.
const a = "CREATE VIEW a AS SELECT * FROM v";
const join_ =
  "CREATE VIEW v AS SELECT t.*, u.c FROM t INNER JOIN u ON t.id = u.id";
const union =
  "CREATE VIEW a AS SELECT 0 AS x, 0 AS y UNION ALL SELECT * FROM v";
const replaced = (sql: string) => sql.replace("CREATE", "CREATE OR REPLACE");

// A revert writes the columns that the view had.
const listed = (sql: string, columns: string) =>
  sql.replace(/(VIEW \w+)/, `$1 (${columns})`);
const both = "`id` UInt32, `a` UInt8";
const xy = "`x` UInt8, `y` UInt8";

const project = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const root = join(dir, "migrations");
  const schema = join(dir, "schema");
  let count = 0;
  // Writes schema/ and generates the change.
  const next = Effect.fnUntraced(function* (
    definitions: readonly string[],
    options: Options = {},
  ) {
    yield* fs.remove(schema, { recursive: true, force: true });
    yield* fs.makeDirectory(schema);
    for (const [i, sql] of definitions.entries())
      yield* fs.writeFileString(join(schema, `${i}.sql`), sql + ";\n");
    const result = yield* generate(root, "step_" + count++, options);
    return { ...result, sql: result.sql.map((sql) => sql.replace(/;$/, "")) };
  });
  const revert = Effect.fnUntraced(function* (options: Options = {}) {
    const last = (yield* fs.readDirectory(root))
      .filter((name) => /^\d/.test(name))
      .sort()
      .at(-1)!;
    const { sql } = yield* generate(root, last, options, true);
    return sql.map((sql) => sql.replace(/;$/, ""));
  });
  return { fs, root, next, revert };
});

it.live("creates tables, then views in the order they read, then others", () =>
  Effect.gen(function* () {
    const p = yield* project;
    const mv = "CREATE MATERIALIZED VIEW mv TO u AS SELECT id, a AS c FROM t";
    const { sql, destructive } = yield* p.next([mv, a, v, t(), u]);
    expect(sql.map((s) => s.split("(")[0]!.trim())).toEqual([
      "CREATE TABLE t",
      "CREATE TABLE u",
      v,
      a,
      "CREATE MATERIALIZED VIEW mv TO u",
    ]);
    expect(destructive).toBe(false);
  }).pipe(Effect.provide(platform)),
);

type Case = {
  before: string[];
  after: string[];
  options?: Options;
  sql: string[];
  // How to undo it, unless values are lost.
  undone?: string[];
  risks?: RegExp;
};
const cases: Record<string, Case> = {
  "a new query": {
    before: [t(), v],
    after: [t(), v + " WHERE a > 1"],
    sql: [again + " WHERE a > 1"],
    undone: [listed(again, both)],
    risks: /v: queries that read the view get the new result/,
  },
  "a new comment": {
    before: [t(), v],
    after: [t(), v.replace(" AS", " COMMENT 'x, y' AS")],
    sql: [again.replace(" AS", " COMMENT 'x, y' AS")],
    undone: [listed(again, both)],
    risks: /v: the view is replaced with the same query/,
  },
  "a wider column, through a view of a view": {
    before: [t(), v, a, "CREATE VIEW other AS SELECT b FROM t"],
    after: [wide, v, a, "CREATE VIEW other AS SELECT b FROM t"],
    options: { rewrite: true },
    sql: ["ALTER TABLE t MODIFY COLUMN a UInt32", again, replaced(a)],
    risks: /a: the view is replaced, so that it matches what it reads now/,
  },
  "a new column under SELECT *": {
    before: [t(), star, a],
    after: [longer, star, a],
    sql: ["ALTER TABLE t ADD COLUMN n UInt8", replaced(star), replaced(a)],
  },
  "a new column under SELECT * in a join": {
    before: [t(), u, join_],
    after: [longer, u, join_],
    sql: ["DROP VIEW v", "ALTER TABLE t ADD COLUMN n UInt8", join_],
    risks: /v: the view is missing until it is created again/,
  },
  "a dropped column": {
    before: [t(), star, a],
    after: [t("id UInt32, a UInt8"), star, a],
    options: { destructive: true },
    sql: ["DROP VIEW v", "ALTER TABLE t DROP COLUMN b", star, replaced(a)],
  },
  "a renamed column": {
    before: [t(), v],
    after: [
      t("id UInt32, z UInt8, b String"),
      "CREATE VIEW v AS SELECT id, z AS a FROM t",
    ],
    options: { rename: ["t.a=z"] },
    sql: [
      "DROP VIEW v",
      "ALTER TABLE t RENAME COLUMN a TO z",
      "CREATE VIEW v AS SELECT id, z AS a FROM t",
    ],
  },
  "a renamed table": {
    before: [t(), v],
    after: [t().replace("TABLE t", "TABLE s"), v.replace("FROM t", "FROM s")],
    options: { renameTable: ["t=s"] },
    sql: ["DROP VIEW v", "RENAME TABLE t TO s", v.replace("FROM t", "FROM s")],
  },
  // The definition of the reader does not change.
  "another order of columns under a UNION": {
    before: ["CREATE VIEW v AS SELECT 1 AS x, 2 AS y", union],
    after: ["CREATE VIEW v AS SELECT 2 AS y, 1 AS x", union],
    sql: ["CREATE OR REPLACE VIEW v AS SELECT 2 AS y, 1 AS x", replaced(union)],
    undone: [
      listed("CREATE OR REPLACE VIEW v AS SELECT 1 AS x, 2 AS y", xy),
      listed(replaced(union), xy),
    ],
  },
  "removed views, the reader first": {
    before: [t(), v, a],
    after: [t()],
    options: { dropView: ["v", "a"] },
    sql: ["DROP VIEW a", "DROP VIEW v"],
    undone: [listed(v, both), listed(a, both)],
    risks: /v: queries that read the view will fail/,
  },
  "a declared list of columns": {
    before: [t(), v.replace("v AS", "v (id UInt32, a UInt8) AS")],
    after: [wide, v.replace("v AS", "v (id UInt32, a UInt32) AS")],
    options: { rewrite: true },
    sql: [
      "ALTER TABLE t MODIFY COLUMN a UInt32",
      again.replace("v AS", "v (`id` UInt32, `a` UInt32) AS"),
    ],
  },
  "a declared list that leaves out a column": {
    before: [t(), star.replace("v AS", "v (id UInt32) AS")],
    after: [t(), star.replace("v AS", "v (id UInt32) AS") + " WHERE a > 1"],
    sql: [
      replaced(star).replace("v AS", "v (`id` UInt32) AS") + " WHERE a > 1",
    ],
  },
};
it.live.each(Object.entries(cases))("generates %s", ([, c]) =>
  Effect.gen(function* () {
    const p = yield* project;
    yield* p.next(c.before);
    const result = yield* p.next(c.after, c.options);
    expect(result.sql).toEqual(c.sql);
    if (c.risks) expect(result.risks.join("\n")).toMatch(c.risks);
    expect((yield* p.next(c.after)).sql).toEqual([]);
    if (c.undone) expect(yield* p.revert()).toEqual(c.undone);
  }).pipe(Effect.provide(platform)),
);

it.live("reverts a new view only with --drop-view", () =>
  Effect.gen(function* () {
    const p = yield* project;
    yield* p.next([t()]);
    yield* p.next([t(), v]);
    expect(String(yield* Effect.flip(p.revert()))).toContain(
      "v: Refusing automatic view deletion. Specify --drop-view name",
    );
    expect(yield* p.revert({ dropView: ["v"] })).toEqual(["DROP VIEW v"]);
  }).pipe(Effect.provide(platform)),
);

it.live("reverts to a view that is older than a column", () =>
  Effect.gen(function* () {
    const p = yield* project;
    // By hand, because generate would replace the view with the table.
    for (const [i, sql] of [
      `${t()};\n${star};`,
      "ALTER TABLE t ADD COLUMN n UInt8;",
      "CREATE OR REPLACE VIEW v AS SELECT id FROM t;",
    ].entries()) {
      const dir = join(p.root, `2020010100000${i}_step`);
      yield* p.fs.makeDirectory(dir, { recursive: true });
      yield* p.fs.writeFileString(join(dir, "migration.sql"), sql);
    }
    expect(yield* p.revert()).toEqual([
      "CREATE OR REPLACE VIEW v (`id` UInt32, `a` UInt8, `b` String) AS SELECT * FROM t",
    ]);
  }).pipe(Effect.provide(platform)),
);

it.live.each<readonly [string, string[], string[], Options, RegExp]>([
  [
    "a missing file",
    [t(), v],
    [t()],
    {},
    /v: Refusing automatic view deletion/,
  ],
  [
    "a view that is still read",
    [t(), v, a],
    [t(), a],
    { dropView: ["v"] },
    /a: The view reads v, which schema\/ does not define/,
  ],
  [
    "a declared type that the query no longer returns",
    [t(), v.replace("v AS", "v (id UInt32, a UInt8) AS")],
    [wide, v.replace("v AS", "v (id UInt32, a UInt8) AS")],
    { rewrite: true },
    /View v has a as UInt8, but its query returns UInt32/,
  ],
  [
    "a view of a column that is gone",
    [t(), v],
    [t("id UInt32, b String"), v],
    { destructive: true },
    /1\.sql: View v: Schema replay failed/,
  ],
  [
    "an outdated view, without naming another one",
    [t()],
    [
      t() + ";\nCREATE VIEW v (id UInt8) AS SELECT id FROM t",
      "CREATE VIEW unrelated AS SELECT 1 AS n",
    ],
    {},
    /\.sql(#\d+)?: View v has id as UInt8/,
  ],
  [
    "a view of a table function",
    [t()],
    [t(), "CREATE VIEW z AS SELECT number FROM numbers(10)"],
    {},
    /1\.sql: View z: .*numbers/,
  ],
  [
    "a table in place of a view",
    [t(), v],
    [t(), t().replace("TABLE t", "TABLE v")],
    { dropView: ["v"] },
    /v: Clickbox cannot turn an ordinary view into a table/,
  ],
  [
    "a view in place of a table",
    [t(), u],
    [t(), v.replace("VIEW v", "VIEW u")],
    { dropTable: ["u"], destructive: true },
    /u: Clickbox cannot turn a table into an ordinary view/,
  ],
])("refuses %s", ([, before, after, options, reason]) =>
  Effect.gen(function* () {
    const p = yield* project;
    yield* p.next(before);
    expect(String(yield* Effect.flip(p.next(after, options)))).toMatch(reason);
  }).pipe(Effect.provide(platform)),
);
