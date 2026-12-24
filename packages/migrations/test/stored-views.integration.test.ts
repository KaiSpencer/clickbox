import { platform } from "@clickbox/core/platform";
import { classifyMigration } from "@clickbox/core/lexer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, layer } from "@effect/vitest";
import { Effect, FileSystem } from "effect";
import { join } from "node:path";
import { classify } from "../src/model.ts";
import { review } from "../src/review.ts";
import { openReplay } from "../src/schema.ts";
import { adoptedOnly, load } from "../src/source.ts";
import { validateDeployment } from "../src/validate.ts";

// Materialized views without a TO table, offline. e2e/stored-views.e2e.test.ts
// has the rest.
const history = (statements: readonly string[]) =>
  Effect.forEach(statements, (sql, i) =>
    Effect.map(classifyMigration(sql), (step) => ({
      ...step,
      sql,
      path: `${i}/migration.sql`,
      digest: "test",
    })),
  );
const t =
  "CREATE TABLE t (id UInt32, a UInt8, s String) ENGINE = MergeTree ORDER BY id";
const u = "CREATE TABLE u (id UInt32) ENGINE = MergeTree ORDER BY id";
const m =
  "CREATE MATERIALIZED VIEW m (id UInt32, n UInt64) ENGINE = SummingMergeTree ORDER BY id AS SELECT id, sum(a) AS n FROM t GROUP BY id";
const kept = "m is a materialized view that keeps its own rows.";
const reads = /^m reads this .*Clickbox can read it, .*Leave what it reads/;

it.live.each<readonly [string, readonly string[], true | string | RegExp]>([
  ["the view", [], true],
  [
    "DEFINER",
    [
      "CREATE MATERIALIZED VIEW d (id UInt32) ENGINE = MergeTree ORDER BY id DEFINER = cb SQL SECURITY DEFINER AS SELECT id FROM t",
    ],
    true,
  ],
  ["an ordinary view on it", ["CREATE VIEW v AS SELECT n FROM m"], true],
  [
    "a new column that it does not read",
    ["ALTER TABLE t ADD COLUMN b UInt8"],
    true,
  ],
  ["DROP VIEW", ["DROP VIEW m"], true],
  ["DROP VIEW IF EXISTS", ["DROP VIEW IF EXISTS m"], true],
  ["its source after DROP VIEW", ["DROP VIEW m", "DROP TABLE t"], true],
  [
    "DROP VIEW after the view that reads it",
    ["CREATE VIEW v AS SELECT n FROM m", "DROP VIEW v", "DROP VIEW m"],
    true,
  ],
  [
    "DROP VIEW while a view reads it",
    ["CREATE VIEW v AS SELECT n FROM m", "DROP VIEW m"],
    "View v reads this",
  ],
  ["DROP TABLE", ["DROP TABLE m"], kept],
  ["RENAME", ["RENAME TABLE m TO w"], kept],
  ["RENAME onto it", [u, "RENAME TABLE u TO m"], kept],
  ["EXCHANGE", [u, "EXCHANGE TABLES u AND m"], kept],
  [
    "MODIFY QUERY",
    ["ALTER TABLE m MODIFY QUERY SELECT id, 1 AS n FROM t"],
    kept,
  ],
  ["ADD COLUMN", ["ALTER TABLE m ADD COLUMN x UInt8"], kept],
  [
    "MODIFY SETTING",
    ["ALTER TABLE m MODIFY SETTING index_granularity = 1"],
    kept,
  ],
  ["INSERT", ["INSERT INTO m VALUES (1, 1)"], kept],
  ["the same name again", [m], "m already exists at this point."],
  ["a dropped source", ["DROP TABLE t"], reads],
  ["a renamed source", ["RENAME TABLE t TO w"], reads],
  ["a dropped source column", ["ALTER TABLE t DROP COLUMN a"], reads],
  ["another source type", ["ALTER TABLE t MODIFY COLUMN a UInt16"], reads],
  [
    "a view for its rows",
    [u, "CREATE MATERIALIZED VIEW w TO u AS SELECT id FROM m"],
    "never runs a view for the rows of m",
  ],
  [
    "a view that reads it on a schedule",
    [
      u,
      "CREATE MATERIALIZED VIEW w REFRESH EVERY 1 DAY APPEND TO u AS SELECT id FROM m",
    ],
    "w uses m, a materialized view that keeps its own rows.",
  ],
  [
    "a view that joins it",
    [
      u,
      "CREATE MATERIALIZED VIEW w TO u AS SELECT id FROM t WHERE id IN (SELECT id FROM m)",
    ],
    "w uses m, a materialized view that keeps its own rows.",
  ],
  [
    "a view that writes to it",
    [u, "CREATE MATERIALIZED VIEW w TO m AS SELECT id FROM u"],
    "w uses m, a materialized view that keeps its own rows.",
  ],
  [
    "an engine that Clickbox does not support",
    ["CREATE MATERIALIZED VIEW w (id UInt32) ENGINE = Log AS SELECT id FROM t"],
    "Not supported: ",
  ],
])("%s", ([, statements, expected]) =>
  Effect.gen(function* () {
    const steps = yield* history([t, m, ...statements]);
    if (expected === true) {
      yield* validateDeployment(steps);
      yield* (yield* openReplay()).at(steps);
      return;
    }
    const { reason } = (yield* Effect.flip(validateDeployment(steps))) as {
      reason: string;
    };
    if (typeof expected === "string") expect(reason).toContain(expected);
    else expect(reason).toMatch(expected);
  }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.live("only this drop of a view loses rows", () =>
  Effect.gen(function* () {
    const steps = yield* history([
      t,
      m,
      u,
      "CREATE MATERIALIZED VIEW w TO u AS SELECT id FROM t",
      "DROP VIEW w",
      "DROP VIEW m",
    ]);
    const reviewed = yield* validateDeployment(steps);
    expect(
      steps.slice(-2).map((step) => ({
        impact: classify(step, reviewed).dataImpact,
        approval: classify(step, reviewed).approval,
        warnings: review(step, reviewed).warnings,
      })),
    ).toEqual([
      {
        impact: "none",
        approval: true,
        warnings: [expect.stringContaining("Pause ingestion")],
      },
      {
        impact: "destructive",
        approval: true,
        warnings: [
          "The view keeps its own rows, and ClickHouse deletes them with it.",
        ],
      },
    ]);
  }).pipe(Effect.scoped, Effect.provide(platform)),
);

// Every reason in checkViewWrites, except that the destination takes no rows:
// ClickHouse runs no view that reads from this one, so nothing else can fail.
it.live.each<readonly [string, string | undefined]>([
  ["SELECT id, 1 AS n FROM s", undefined],
  ["SELECT toString(id) AS id, 1 AS n FROM s", undefined],
  ["SELECT e AS id FROM s", "A view cannot read s.e, because"],
  ["SELECT twice AS id FROM s", "A view cannot read s.twice, because"],
  ["SELECT id FROM s WHERE _part != ''", "A view cannot use _part on its"],
  [
    "SELECT id FROM s WHERE id IN (SELECT id FROM (SELECT id FROM s) AS a PREWHERE id = 1)",
    "ClickHouse cannot run the query of view w: check SQL and dependencies (ILLEGAL_PREWHERE). Every insert into the source table would fail.",
  ],
  [
    "SELECT groupArray(id) AS id FROM s",
    "View w returns id as Array(UInt32), which ClickHouse cannot convert to UInt32 in w. Every insert",
  ],
])("a view must be able to store what %s returns", ([query, refused]) =>
  Effect.gen(function* () {
    const steps = yield* history([
      "CREATE TABLE s (id UInt32, e UInt32 EPHEMERAL, twice UInt32 ALIAS e * 2) ENGINE = MergeTree ORDER BY id",
      "CREATE MATERIALIZED VIEW w (id UInt32, n UInt64) ENGINE = MergeTree ORDER BY id AS " +
        query,
    ]);
    const result = yield* Effect.result((yield* openReplay()).checked(steps));
    expect(
      result._tag === "Failure" ? String(result.failure) : undefined,
    ).toEqual(refused && expect.stringContaining(refused));
  }).pipe(Effect.scoped, Effect.provide(platform)),
);

layer(NodeServices.layer)("where the statement may be", (it) => {
  const project = Effect.fn(function* (directories: Record<string, string>) {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    for (const [name, sql] of Object.entries(directories)) {
      yield* fs.makeDirectory(join(root, name));
      yield* fs.writeFileString(join(root, name, "migration.sql"), sql);
    }
    return root;
  });
  const baseline = { "20260101000000_adopt": `${t};\n${m};\n` };
  it.effect("the first migration, if adoption wrote it", () =>
    Effect.gen(function* () {
      const root = yield* project(baseline);
      expect((yield* load(root)).map((s) => s.kind)).toEqual([
        "create",
        "storedView",
      ]);
      const desired = yield* history([t, m]);
      yield* adoptedOnly(root, desired);
      const other = yield* history([t, m.replace("VIEW m", "VIEW w")]);
      expect(yield* Effect.flip(adoptedOnly(root, other))).toMatchObject({
        reason: expect.stringContaining("needs an explicit TO table"),
      });
      expect(
        yield* Effect.flip(adoptedOnly(yield* project({}), desired)),
      ).toMatchObject({ _tag: "InvalidMigration" });
    }),
  );
  for (const directories of [
    { "20260101000000_initial": `${t};\n${m};\n` },
    { ...baseline, "20260102000000_adopt": m.replace("VIEW m", "VIEW w") },
  ] as Record<string, string>[])
    it.effect("no other one: " + Object.keys(directories).join(", "), () =>
      Effect.gen(function* () {
        const root = yield* project(directories);
        expect(yield* Effect.flip(load(root))).toMatchObject({
          reason: expect.stringContaining("needs an explicit TO table"),
        });
      }),
    );
});
