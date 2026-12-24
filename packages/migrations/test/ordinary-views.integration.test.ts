import { platform } from "@clickbox/core/platform";
import { classifyMigration } from "@clickbox/core/lexer";
import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { classify } from "../src/model.ts";
import { review } from "../src/review.ts";
import { openReplay } from "../src/schema.ts";
import { validateDeployment } from "../src/validate.ts";

// Each inner list is one migration.
const history = (migrations: readonly (readonly string[])[]) =>
  Effect.forEach(
    migrations.flatMap((statements, m) =>
      statements.map((sql, i) => ({ sql, path: `${m}/migration.sql#${i}` })),
    ),
    ({ sql, path }) =>
      Effect.map(classifyMigration(sql), (step) => ({
        ...step,
        sql,
        path,
        digest: "test",
      })),
  );
const tables = [
  "CREATE TABLE t (id UInt32, a UInt8, s String) ENGINE=MergeTree ORDER BY id",
  "CREATE TABLE u (id UInt32, a UInt8) ENGINE=ReplacingMergeTree ORDER BY id",
];
const mv = "CREATE MATERIALIZED VIEW mv TO u AS SELECT id, a FROM t";
const v = "CREATE VIEW v AS SELECT id, a FROM t";

it.effect.each<readonly [string, readonly string[], true | string]>([
  ["a query without a table", ["CREATE VIEW v AS SELECT 1 AS x"], true],
  ["IF NOT EXISTS", ["CREATE VIEW IF NOT EXISTS v AS SELECT id FROM t"], true],
  [
    "OR REPLACE of nothing",
    ["CREATE OR REPLACE VIEW v AS SELECT 1 AS x"],
    true,
  ],
  ["OR REPLACE", [v, "CREATE OR REPLACE VIEW v AS SELECT id FROM t"], true],
  ["DROP and CREATE", [v, "DROP VIEW v", v], true],
  [
    "syntax that a materialized view may not use",
    [
      "CREATE VIEW v COMMENT 'x' AS SELECT * EXCEPT(a) REPLACE(id + 1 AS id) FROM u FINAL SAMPLE 1 UNION ALL SELECT COLUMNS('^id$') FROM t PREWHERE a = 1 SETTINGS max_threads = 1",
    ],
    true,
  ],
  ["another view", [v, "CREATE VIEW w AS SELECT * FROM v"], true],
  [
    "a list from WITH",
    ["CREATE VIEW v AS WITH [1, 2] AS t SELECT 1 IN t AS x"],
    true,
  ],
  [
    "a table after IN",
    ["CREATE VIEW v AS SELECT id FROM t WHERE id IN u"],
    "Not supported: table, column or alias after IN (u). Use a subquery",
  ],
  // ClickHouse stores this as the table t.
  [
    "a list from SELECT after IN",
    ["CREATE VIEW v AS SELECT [1, 2] AS t, 1 IN t AS x"],
    "table, column or alias after IN (t)",
  ],
  [
    "a parameter",
    ["CREATE VIEW v AS SELECT id FROM t WHERE id = {p:UInt32}"],
    "Not supported: query parameters (p)",
  ],
  [
    "another database",
    ["CREATE VIEW v AS SELECT id FROM other.t"],
    "Not supported: database qualifier (other).",
  ],
  [
    "a name in another database",
    ["CREATE VIEW other.v AS SELECT id FROM t"],
    "Not supported: database qualifier (other).",
  ],
  [
    "a table function",
    ["CREATE VIEW v AS SELECT id FROM merge('^t')"],
    "Not supported: table function (merge).",
  ],
  [
    "a function that reads elsewhere",
    ["CREATE VIEW v AS SELECT dictGetHierarchy('d', id) AS x FROM t"],
    "cannot reach outside their database: function dictGetHierarchy",
  ],
  [
    "INTO OUTFILE",
    ["CREATE VIEW v AS SELECT id FROM t INTO OUTFILE 'x' FORMAT CSV"],
    "Not supported: FORMAT.",
  ],
  [
    "a security clause",
    ["CREATE VIEW v SQL SECURITY INVOKER AS SELECT id FROM t"],
    "Not supported: DEFINER and SQL SECURITY on a view.",
  ],
  [
    "a filter in a setting",
    [
      "CREATE VIEW v AS SELECT id FROM t SETTINGS additional_table_filters = {'t': 'a = 1'}",
    ],
    "Not supported: SETTINGS (additional_table_filters).",
  ],
  [
    "a UUID",
    [
      "CREATE VIEW v UUID '11111111-1111-1111-1111-111111111111' AS SELECT id FROM t",
    ],
    "Not supported: UUID.",
  ],
  [
    "names without types",
    ["CREATE VIEW v (x) AS SELECT id FROM t"],
    "Not supported: column names without types.",
  ],
  [
    "column clauses",
    ["CREATE VIEW v (id UInt32 COMMENT 'x') AS SELECT id FROM t"],
    "Not supported: column clauses in a view (id).",
  ],
  // Names that are taken.
  ["a second CREATE", [v, v], "v already exists at this point."],
  [
    "a second IF NOT EXISTS",
    [v, "CREATE VIEW IF NOT EXISTS v AS SELECT id FROM t"],
    "v already exists at this point.",
  ],
  [
    "OR REPLACE over a table",
    ["CREATE OR REPLACE VIEW t AS SELECT 1 AS x"],
    "t is a table, and CREATE OR REPLACE VIEW would delete its rows.",
  ],
  [
    "OR REPLACE over a materialized view",
    [mv, "CREATE OR REPLACE VIEW mv AS SELECT 1 AS x"],
    "mv is a materialized view, and CREATE OR REPLACE VIEW would delete it.",
  ],
  [
    "a table over a view",
    [v, "CREATE TABLE IF NOT EXISTS v (id UInt8) ENGINE=Memory"],
    "v already exists at this point.",
  ],
  [
    "a materialized view over a view",
    [v, "CREATE MATERIALIZED VIEW v TO u AS SELECT id, a FROM t"],
    "v already exists at this point.",
  ],
  // Statements that only a table supports.
  [
    "INSERT",
    [v, "INSERT INTO v VALUES (1, 1)"],
    "v is a view. Insert into the table that it reads.",
  ],
  ["DROP TABLE", [v, "DROP TABLE v"], "v is a view. Use DROP VIEW."],
  [
    "MODIFY QUERY",
    [v, "ALTER TABLE v MODIFY QUERY SELECT id FROM t"],
    "v is a view. Use CREATE OR REPLACE VIEW",
  ],
  [
    "MODIFY COMMENT",
    [v, "ALTER TABLE v MODIFY COMMENT 'x'"],
    "v is a view. Use CREATE OR REPLACE VIEW",
  ],
  ["RENAME", [v, "RENAME TABLE v TO w"], "v is a view. Use CREATE OR REPLACE"],
  [
    "RENAME onto it",
    [v, "RENAME TABLE u TO v"],
    "v is a view. Use CREATE OR REPLACE",
  ],
  ["EXCHANGE", [v, "EXCHANGE TABLES u AND v"], "v is a view."],
  // A column can have the name of a view.
  ["a column named like it", [v, "ALTER TABLE u RENAME COLUMN a TO v"], true],
  // Materialized views.
  [
    "a materialized view that reads it",
    [v, "CREATE MATERIALIZED VIEW w TO u AS SELECT id, a FROM v"],
    "A materialized view cannot use the view v.",
  ],
  [
    "a materialized view that joins it",
    [
      v,
      "CREATE MATERIALIZED VIEW w TO u AS SELECT t.id AS id, v.a AS a FROM t JOIN v ON t.id = v.id",
    ],
    "A materialized view cannot use the view v.",
  ],
  [
    "a materialized view that writes to it",
    [v, "CREATE MATERIALIZED VIEW w TO v AS SELECT id, a FROM t"],
    "A materialized view cannot use the view v.",
  ],
  [
    "a new query that reads it",
    [mv, v, "ALTER TABLE mv MODIFY QUERY SELECT id, a FROM v"],
    "A materialized view cannot use the view v.",
  ],
  [
    "reading a materialized view",
    [mv, "CREATE VIEW v AS SELECT id FROM mv"],
    "Name a table instead of the materialized view mv.",
  ],
  // Changes to what it reads.
  [
    "a dropped column",
    [v, "ALTER TABLE t DROP COLUMN a"],
    "View v reads this, and would fail",
  ],
  [
    "a dropped column it does not read",
    [v, "ALTER TABLE t DROP COLUMN s"],
    true,
  ],
  [
    "a dropped column under SELECT *",
    ["CREATE VIEW v AS SELECT * FROM t", "ALTER TABLE t DROP COLUMN s"],
    "View v reads this",
  ],
  [
    "a dropped column after a replacement",
    [
      v,
      "CREATE OR REPLACE VIEW v AS SELECT id FROM t",
      "ALTER TABLE t DROP COLUMN a",
    ],
    true,
  ],
  [
    "a dropped column between DROP and CREATE",
    [
      v,
      "DROP VIEW v",
      "ALTER TABLE t DROP COLUMN a",
      "CREATE VIEW v AS SELECT id FROM t",
    ],
    true,
  ],
  [
    "a renamed column",
    [v, "ALTER TABLE t RENAME COLUMN a TO b"],
    "View v reads this",
  ],
  [
    "a name the query already uses",
    [
      "CREATE VIEW v AS SELECT id, a + 1 AS n FROM t WHERE n > 1",
      "ALTER TABLE t RENAME COLUMN s TO n",
    ],
    "View v reads this",
  ],
  ["a dropped table", [v, "DROP TABLE t"], "View v reads this"],
  ["a renamed table", [v, "RENAME TABLE t TO w"], "View v reads this"],
  [
    "a materialized view with the name of a view that is read",
    [
      "CREATE VIEW v AS SELECT id FROM t",
      "CREATE VIEW w AS SELECT count() AS n FROM v",
      "DROP VIEW v",
      "CREATE MATERIALIZED VIEW v TO u AS SELECT id FROM t",
    ],
    "View w reads v, and cannot read a materialized view.",
  ],
  [
    "a renamed table after a drop",
    [
      v,
      "DROP VIEW v",
      "RENAME TABLE t TO w",
      "CREATE VIEW v AS SELECT id, a FROM w",
    ],
    true,
  ],
  [
    "a dropped table after a replacement",
    [v, "CREATE OR REPLACE VIEW v AS SELECT id FROM u", "DROP TABLE t"],
    true,
  ],
  [
    "a table in a subquery",
    [
      "CREATE VIEW v AS SELECT id FROM t WHERE id IN (SELECT id FROM u)",
      "DROP TABLE u",
    ],
    "View v reads this",
  ],
  [
    "a table with the name of a list",
    ["CREATE VIEW v AS WITH [1, 2] AS u SELECT 1 IN u AS x", "DROP TABLE u"],
    true,
  ],
  ["a new default", [v, "ALTER TABLE t MODIFY COLUMN a UInt8 DEFAULT 3"], true],
  ["a new column", [v, "ALTER TABLE t ADD COLUMN n UInt8"], true],
  [
    "a new column that changes a UNION",
    [
      "CREATE VIEW v AS SELECT * FROM u UNION ALL SELECT id, a FROM t",
      "ALTER TABLE u ADD COLUMN n UInt8",
    ],
    "View v reads this",
  ],
])("validation: %s", ([, statements, expected]) =>
  Effect.gen(function* () {
    const steps = yield* history([[...tables, ...statements]]);
    const result = yield* Effect.result(validateDeployment(steps));
    if (expected === true) expect(result._tag).toBe("Success");
    else
      expect(result._tag === "Failure" && result.failure.message).toContain(
        expected,
      );
  }),
);

it.effect("reviews a replacement, a drop and columns that views miss", () =>
  Effect.gen(function* () {
    const steps = yield* history([
      tables,
      ["CREATE VIEW v AS SELECT * FROM t", "CREATE VIEW w AS SELECT * FROM v"],
      ["ALTER TABLE t ADD COLUMN x UInt8"],
      [
        "ALTER TABLE t ADD COLUMN y UInt8",
        "CREATE OR REPLACE VIEW v AS SELECT * FROM t",
      ],
      ["DROP VIEW w"],
    ]);
    const reviewed = yield* validateDeployment(steps);
    const [created, , first, second, replaced, dropped] = steps
      .slice(2)
      .map((step) => ({
        ...classify(step, reviewed),
        warnings: review(step, reviewed).warnings.join(" "),
      }));
    expect(created).toMatchObject({
      compatibility: "additive",
      approval: false,
      warnings: "",
    });
    expect(first).toMatchObject({ approval: false });
    expect(first!.warnings).toContain("replace v with CREATE OR REPLACE VIEW");
    // The same migration replaces v.
    expect(second!.warnings).toBe("");
    expect(replaced).toMatchObject({
      compatibility: "behavioral",
      dataImpact: "none",
      approval: true,
    });
    expect(replaced!.warnings).toContain("get the new result.");
    expect(replaced!.warnings).toContain("If this query returns new columns");
    // Replacing v does not give w its new columns.
    expect(replaced!.warnings).toContain("replace w with");
    expect(dropped).toMatchObject({
      compatibility: "breaking",
      approval: true,
    });
    expect(dropped!.warnings).toBe(
      "Queries that read the view fail until it exists again.",
    );
  }),
);

it.effect("names the readers of a view that is dropped and created", () =>
  Effect.gen(function* () {
    const steps = yield* history([
      [
        "CREATE VIEW v AS SELECT 1 AS a",
        "CREATE VIEW w AS SELECT * FROM v",
        "DROP VIEW v",
        "CREATE VIEW v AS SELECT 1 AS a, 2 AS b",
      ],
    ]);
    const reviewed = yield* validateDeployment(steps);
    const warnings = steps.map((s) => review(s, reviewed).warnings.join(" "));
    expect(warnings[1]).toBe("");
    expect(warnings[3]).toMatch(
      /^If this query returns new columns.*replace w/,
    );
  }),
);

const widen = "ALTER TABLE t MODIFY COLUMN a UInt32";
const again = "CREATE OR REPLACE VIEW v AS SELECT id, a FROM t";
const w = "CREATE VIEW w AS SELECT a FROM v";
const wAgain = "CREATE OR REPLACE VIEW w AS SELECT a FROM v";
const pair = "CREATE VIEW v AS SELECT 1 AS a, 2 AS b";
const reversed = "CREATE OR REPLACE VIEW v AS SELECT 2 AS b, 1 AS a";
const union =
  "CREATE VIEW w AS SELECT 0 AS a, 0 AS b UNION ALL SELECT * FROM v";
// DESCRIBE prints these over several lines.
const named =
  "Tuple(a UInt8, b Tuple(c Array(Tuple(d UInt8, e String)), `x,\\n  (y` LowCardinality(String)))";
it.live.each<readonly [string, readonly (readonly string[])[], true | string]>([
  [
    "a tuple with named fields",
    [
      [
        `CREATE TABLE n (id UInt8, t ${named}, m Map(String, ${named})) ENGINE=MergeTree ORDER BY id`,
        "CREATE VIEW v AS SELECT * FROM n",
        `CREATE VIEW w (t ${named}) AS SELECT t FROM v`,
      ],
      ["ALTER TABLE n ADD COLUMN z UInt8"],
    ],
    true,
  ],
  [
    "another type in such a tuple",
    [
      [
        `CREATE TABLE n (id UInt8, t ${named}) ENGINE=MergeTree ORDER BY id`,
        `CREATE VIEW v (t ${named.replace("d UInt8", "d UInt16")}) AS SELECT t FROM n`,
      ],
    ],
    "View v has t as",
  ],
  ...["a\uFFFD", "a\\xFF"].map(
    (name) =>
      [
        `a LowCardinality that an aggregate state wraps, in ${name}`,
        [
          [
            `CREATE TABLE n (id UInt8, \`${name}\` SimpleAggregateFunction(anyLast, LowCardinality(String))) ENGINE=AggregatingMergeTree ORDER BY id`,
            `CREATE VIEW v AS SELECT id, \`${name}\` FROM n`,
            `CREATE VIEW w (\`${name}\` SimpleAggregateFunction(anyLast, LowCardinality(String))) AS SELECT \`${name}\` FROM n`,
          ],
          ["ALTER TABLE n ADD COLUMN z UInt8"],
        ],
        true,
      ] as const,
  ),
  // Only LowCardinality differs, and text shows one name for both.
  ...["a\\xFE", "a\uFFFD"].flatMap((other) =>
    ["LowCardinality(String)", "String"].map(
      (type) =>
        [
          `two such names, ${other} and one declared as ${type}`,
          [
            [
              `CREATE TABLE n (id UInt8, \`a\\xFF\` LowCardinality(String), \`${other}\` String) ENGINE=MergeTree ORDER BY id`,
              `CREATE VIEW v (\`a\\xFF\` ${type}, \`${other}\` ${type === "String" ? "LowCardinality(String)" : "String"}) AS SELECT \`${other}\`, \`a\\xFF\` FROM n`,
            ],
          ],
          "Cannot read the type of a",
        ] as const,
    ),
  ),
  [
    "two such names with one type",
    [
      [
        "CREATE TABLE n (id UInt8, `a\\xFF` String, `a\\xFE` String) ENGINE=MergeTree ORDER BY id",
        "CREATE VIEW v (`a\\xFF` String, `a\\xFE` String) AS SELECT `a\\xFF`, `a\\xFE` FROM n",
      ],
    ],
    true,
  ],
  ["the view alone", [[v]], true],
  [
    "a wider column",
    [[v], [widen]],
    "View v has a as UInt8, but its query returns UInt32 after this migration.",
  ],
  ["a wider column and a new view", [[v], [widen, again]], true],
  // Between the two, reads would be wrong.
  ["a new view in the next migration", [[v], [widen], [again]], "View v has a"],
  ["a new view before the change", [[v], [again, widen]], "View v has a"],
  [
    "a type that the view hides",
    [["CREATE VIEW v AS SELECT toString(a) AS a FROM t"], [widen]],
    true,
  ],
  [
    "a view of a view",
    [
      [v, w],
      [widen, again],
    ],
    "View w has a as UInt8",
  ],
  [
    "both views in the wrong order",
    [
      [v, w],
      [widen, wAgain, again],
    ],
    "View w has a",
  ],
  [
    "both views in order",
    [
      [v, w],
      [widen, again, wAgain],
    ],
    true,
  ],
  [
    "both views dropped and created",
    [
      [v, w],
      ["DROP VIEW w", "DROP VIEW v", widen, v, w],
    ],
    true,
  ],
  [
    "a replacement with another type",
    [
      [v, w],
      ["CREATE OR REPLACE VIEW v AS SELECT id, toString(a) AS a FROM t"],
    ],
    "View w has a as UInt8, but its query returns String",
  ],
  [
    "a view that loses what it reads",
    [[v, w], ["CREATE OR REPLACE VIEW v AS SELECT id FROM t"]],
    "View w cannot be read after this migration",
  ],
  [
    "a dropped view that another reads",
    [[v, w], ["DROP VIEW v"]],
    "View w cannot be read",
  ],
  // The pattern matches nothing until the last of these columns exists.
  [
    "a new column that breaks an aggregate",
    [
      ["CREATE VIEW v AS SELECT count() AS n, COLUMNS('^extra') FROM t"],
      [
        "ALTER TABLE t ADD COLUMN x UInt8",
        "ALTER TABLE t ADD COLUMN extra UInt8",
      ],
    ],
    "View v cannot be read after this migration",
  ],
  [
    "the same in one statement",
    [
      ["CREATE VIEW v AS SELECT count() AS n, COLUMNS('^extra') FROM t"],
      ["ALTER TABLE t ADD COLUMN extra UInt8, ADD COLUMN x UInt8"],
    ],
    "View v cannot be read after this migration",
  ],
  // UNION matches columns by position, so w would swap a and b.
  [
    "another order of columns under a UNION",
    [[pair, union], [reversed]],
    "View w reads v, which now has other columns or another order of columns.",
  ],
  [
    "another order after a drop",
    [
      [pair, union],
      ["DROP VIEW v", "CREATE VIEW v AS SELECT 2 AS b, 1 AS a"],
    ],
    "View w reads v",
  ],
  [
    "another order and a new reader",
    [
      [pair, union],
      [reversed, union.replace("CREATE", "CREATE OR REPLACE")],
    ],
    true,
  ],
  [
    "the same order under a UNION",
    [[pair, union], ["CREATE OR REPLACE VIEW v AS SELECT 3 AS a, 4 AS b"]],
    true,
  ],
  [
    "another order that is read by name",
    [[pair, "CREATE VIEW w AS SELECT * FROM v"], [reversed]],
    true,
  ],
  [
    "a new column with a name that a reader uses",
    [
      [
        "CREATE VIEW v AS SELECT id FROM t",
        "CREATE VIEW w AS SELECT v.id, a FROM v INNER JOIN u ON v.id = u.id",
      ],
      ["CREATE OR REPLACE VIEW v AS SELECT id, a FROM t"],
    ],
    "View w reads v",
  ],
  // Without it, a comes from u.
  [
    "a lost column that a reader finds elsewhere",
    [
      [
        "CREATE VIEW v AS SELECT id, a FROM t",
        "CREATE VIEW w AS SELECT v.id, a FROM v INNER JOIN u ON v.id = u.id",
      ],
      ["CREATE OR REPLACE VIEW v AS SELECT id FROM t"],
    ],
    "View w reads v",
  ],
  [
    "a new column that no reader uses",
    [
      [
        "CREATE VIEW v AS SELECT id FROM t",
        "CREATE VIEW w AS SELECT v.id, a FROM v INNER JOIN u ON v.id = u.id",
      ],
      ["CREATE OR REPLACE VIEW v AS SELECT id, s FROM t"],
    ],
    true,
  ],
  [
    "declared columns",
    [["CREATE VIEW v (id UInt32) AS SELECT id FROM t"]],
    true,
  ],
  [
    "a declared type that the query does not return",
    [["CREATE VIEW v (id UInt64) AS SELECT id FROM t"]],
    "View v has id as UInt64, but its query returns UInt32",
  ],
  [
    "a declared name that the query does not return",
    [["CREATE VIEW v (x UInt32) AS SELECT id FROM t"]],
    "View v has a column x that its query does not return",
  ],
  [
    "a missing source",
    [["CREATE VIEW v AS SELECT id FROM nope"]],
    "Schema replay failed",
  ],
  [
    "a view that reads itself",
    [[v], ["CREATE OR REPLACE VIEW v AS SELECT * FROM v"]],
    "Schema replay failed",
  ],
  [
    "a swap of equal tables",
    [
      [
        v,
        "CREATE TABLE t2 (id UInt32, a UInt8, s String) ENGINE=MergeTree ORDER BY (id, a)",
      ],
      ["EXCHANGE TABLES t AND t2"],
    ],
    true,
  ],
  [
    "a swap that changes a type",
    [
      [
        v,
        "CREATE TABLE t2 (id UInt32, a UInt32, s String) ENGINE=MergeTree ORDER BY id",
      ],
      ["EXCHANGE TABLES t AND t2"],
    ],
    "View v uses one of these tables, so both need the same columns",
  ],
  [
    "a swap under FINAL",
    [
      [
        "CREATE VIEW v AS SELECT id FROM u FINAL",
        "CREATE TABLE u2 (id UInt32, a UInt8) ENGINE=MergeTree ORDER BY id",
      ],
      ["EXCHANGE TABLES u AND u2"],
    ],
    "The query of view v uses FINAL",
  ],
])("replay: %s", ([, migrations, expected]) =>
  Effect.gen(function* () {
    const steps = yield* history([tables, ...migrations]);
    // One engine can be open at a time.
    const all = yield* openReplay().pipe(
      Effect.flatMap((replay) => replay.checked(steps)),
      Effect.scoped,
      Effect.result,
    );
    if (expected === true) expect(all._tag).toBe("Success");
    else
      expect(all._tag === "Failure" && all.failure.message).toContain(expected);
    // Deployment replays what ran, then checks only the new migration.
    const last = steps.slice(-migrations.at(-1)!.length);
    const applied = steps.slice(0, steps.length - last.length);
    const pending = yield* Effect.gen(function* () {
      const replay = yield* openReplay();
      yield* replay.checked(applied, []);
      return yield* replay.checked(steps, last);
    }).pipe(Effect.scoped, Effect.result);
    // An earlier migration is not checked again.
    expect(pending._tag).toBe(migrations.length > 2 ? "Success" : all._tag);
  }).pipe(Effect.provide(platform)),
);

it.live("keeps the columns that a view was created with", () =>
  Effect.gen(function* () {
    const steps = yield* history([
      tables,
      ["CREATE VIEW v AS SELECT * FROM u"],
      ["ALTER TABLE u ADD COLUMN n UInt8"],
      ["CREATE OR REPLACE VIEW v AS SELECT * FROM u"],
    ]);
    const replay = yield* openReplay();
    const columns = (end: number) =>
      Effect.map(
        replay.checked(steps.slice(0, end)),
        (snapshot) => snapshot.find((o) => o.name === "v")!.sql,
      );
    const before = "CREATE VIEW v (`id` UInt32, `a` UInt8) AS SELECT * FROM u;";
    expect(yield* columns(3)).toBe(before);
    expect(yield* columns(4)).toBe(before);
    expect(yield* columns(5)).toContain("`n` UInt8");
  }).pipe(Effect.scoped, Effect.provide(platform)),
);
