import * as NodeServices from "@effect/platform-node/NodeServices";
import { Database } from "@clickbox/core";
import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { parseChanges } from "./generate.ts";
import { additions, notCleaned, reused } from "./leftovers.ts";
import { classify } from "./model.ts";
import { olderServer } from "./older-server.ts";
import { review } from "./review.ts";
import { validateDeployment } from "./validate.ts";

const table = (engine: string, projections = "", settings = "") =>
  `CREATE TABLE t (id UInt32, n UInt32${projections}) ENGINE=${engine}${engine === "Memory" ? "" : " ORDER BY id"}${settings && " SETTINGS " + settings}`;
const T = table("MergeTree");
const ADD = "ALTER TABLE t ADD PROJECTION p (SELECT n ORDER BY n)";
const NOTHING =
  /^Nothing to change, so Clickbox records the statement without running it\.$/;
const ADD_Q = "ADD PROJECTION q (SELECT id ORDER BY id)";
const mode = "deduplicate_merge_projection_mode";
const deletes = "lightweight_mutation_projection_mode";

const read = (sql: string[]) =>
  parseChanges(sql.map((s) => s + ";")).pipe(
    // Each statement is a migration of its own.
    Effect.map((steps) =>
      steps.map((step, i) => ({ ...step, path: `${i}/migration.sql` })),
    ),
    Effect.scoped,
    Effect.provide(NodeServices.layer),
  );
const last = Effect.fnUntraced(function* (sql: string[]) {
  const steps = yield* read(sql);
  const reviewed = yield* validateDeployment(steps);
  const step = steps.at(-1)!;
  return {
    warnings: review(step, reviewed).warnings.join(" "),
    approval: classify(step, reviewed).approval,
  };
});

it.effect.each<readonly [string[], RegExp]>([
  [[ADD], /No table t exists at this point/],
  [[table("Memory"), ADD], /needs a MergeTree table\. t uses Memory/],
  [[T, ADD, ADD], /Projection t\.p already exists at this point/],
  [[T, "ALTER TABLE t DROP PROJECTION p"], /No projection t\.p exists/],
  // ClickHouse would accept this and ignore the position.
  [[T, ADD.replace(")", ") AFTER q")], /No projection t\.q exists/],
  [
    [table("ReplacingMergeTree"), ADD],
    /refuses projections on a ReplacingMergeTree table while deduplicate_merge_projection_mode is 'throw'.*= 'rebuild'\. With 'drop'/,
  ],
  [
    [
      table("SummingMergeTree", "", `${mode} = 'rebuild'`),
      `ALTER TABLE t RESET SETTING ${mode}`,
      ADD,
    ],
    /refuses projections on a SummingMergeTree table/,
  ],
  [
    [table("MergeTree", "", `${mode} = 'ignore'`), ADD],
    /can keep rows that a merge removes.*= 'rebuild'/,
  ],
  [[T, `${ADD}, MODIFY SETTING ${mode} = 'ignore'`], /Use 'rebuild' or 'drop'/],
  [[T, `${ADD}, DROP PROJECTION p`], /cannot change PROJECTION p twice/],
  [
    [T, ADD, "ALTER TABLE t DROP COLUMN n"],
    /Column t\.n is used by PROJECTION p/,
  ],
  [
    [T, ADD, "ALTER TABLE t RENAME COLUMN n TO m"],
    /Column t\.n is used by PROJECTION p/,
  ],
  [
    [T, ADD.replace("(SELECT n", "(SELECT row_number() OVER (ORDER BY id), n")],
    /window function in PROJECTION/,
  ],
  [
    [T, ADD.replace("(SELECT n", "(SELECT dictGet('d', 'v', id), n")],
    /dictGet/,
  ],
  // These rewrite parts, so they are not migrations.
  [[T, ADD, "ALTER TABLE t CLEAR PROJECTION p"], /CLEAR PROJECTION/],
  [[T, ADD, "ALTER TABLE t MATERIALIZE PROJECTION p"], /MATERIALIZE/],
])("refuses %s", ([sql, reason]) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(last(sql));
    expect("reason" in error && error.reason).toMatch(reason);
  }),
);

it.effect.each<readonly [string[], boolean, RegExp]>([
  // Something can already delete rows from this table.
  [[T, ADD], true, /DELETE FROM t fails.*= 'rebuild', or 'drop'/],
  [
    [T, `${ADD}, MODIFY SETTING ${deletes} = 'rebuild'`],
    false,
    /^(?!.*DELETE FROM)/,
  ],
  [
    [table("MergeTree", "", `${deletes} = 'drop'`), ADD],
    false,
    /^(?!.*DELETE FROM)/,
  ],
  [
    [
      table("MergeTree", "", `${deletes} = 'rebuild'`),
      `${ADD}, RESET SETTING ${deletes}`,
    ],
    true,
    /DELETE FROM t fails/,
  ],
  // DELETE FROM fails already.
  [[T, ADD, ADD.replace("N p", "N q")], false, /^(?!.*DELETE FROM)/],
  [
    [T, ADD, "ALTER TABLE t DROP PROJECTION p"],
    false,
    /slower without the projection/,
  ],
  [[T, ADD, ADD.replace("p (", "IF NOT EXISTS p (")], false, NOTHING],
  [[T, "ALTER TABLE t DROP PROJECTION IF EXISTS p"], false, NOTHING],
  // The other action has to run.
  [
    [T, "ALTER TABLE t DROP PROJECTION IF EXISTS p, DROP COLUMN n"],
    true,
    /^Stored values will be lost\.$/,
  ],
  // The order of the actions makes no difference.
  ...[
    `ALTER TABLE t DROP PROJECTION p, ${ADD_Q}`,
    `ALTER TABLE t ${ADD_Q}, DROP PROJECTION p`,
  ].map((sql): [string[], boolean, RegExp] => [
    [T, ADD, sql],
    false,
    /^(?!.*DELETE FROM)/,
  ]),
  [
    [
      table(
        "ReplacingMergeTree",
        ", PROJECTION p (SELECT n ORDER BY n)",
        `${mode} = 'rebuild'`,
      ),
      `ALTER TABLE t MODIFY SETTING ${mode} = 'ignore'`,
    ],
    false,
    /can keep rows that a merge removes/,
  ],
  [
    [
      table(
        "MergeTree",
        ", PROJECTION p (SELECT n ORDER BY n)",
        `${deletes} = 'drop'`,
      ),
      `ALTER TABLE t RESET SETTING ${deletes}`,
    ],
    false,
    /DELETE FROM t fails/,
  ],
  [
    [T, `ALTER TABLE t MODIFY SETTING ${deletes} = 'throw'`],
    false,
    /^(?!.*DELETE FROM)/,
  ],
])("reviews %s", ([sql, approval, warning]) =>
  Effect.gen(function* () {
    const result = yield* last(sql);
    expect(result.approval).toBe(approval);
    expect(result.warnings).toMatch(warning);
  }),
);

it.effect("a table of the same migration needs no approval", () =>
  Effect.gen(function* () {
    const steps = (yield* read([T, ADD])).map((step, i) => ({
      ...step,
      path: `1/migration.sql#0000000${i + 1}`,
    }));
    const reviewed = yield* validateDeployment(steps);
    expect(classify(steps[1]!, reviewed).approval).toBe(false);
    expect(review(steps[1]!, reviewed).warnings.join()).toContain(
      "DELETE FROM",
    );
  }),
);

it.effect.each<readonly [string, string, string, RegExp]>([
  ["", ", PROJECTION p (SELECT n ORDER BY n)", "", /DELETE FROM t fails/],
  [
    "",
    ", PROJECTION p (SELECT n ORDER BY n)",
    `${deletes} = 'rebuild'`,
    /^(?!.*DELETE FROM)/,
  ],
  // It failed before.
  [
    ", PROJECTION p (SELECT n ORDER BY n)",
    ", PROJECTION q (SELECT n ORDER BY n)",
    "",
    /^(?!.*DELETE FROM)/,
  ],
  // The new name gets the old table, and nobody uses that name yet.
  [", PROJECTION p (SELECT n ORDER BY n)", "", "", /^(?!.*DELETE FROM)/],
])(
  "warns if a swap brings the first projection: %s to %s %s",
  ([before, after, settings, warning]) =>
    Effect.gen(function* () {
      const steps = (yield* read([
        table("MergeTree", before),
        table("MergeTree", after, settings).replace("TABLE t", "TABLE t_new"),
        "EXCHANGE TABLES t AND t_new",
      ])).map((step, i) => ({
        ...step,
        path: `${Math.min(i, 1)}/migration.sql#0000000${i}`,
      }));
      const reviewed = yield* validateDeployment(steps);
      expect(review(steps[2]!, reviewed).warnings.join(" ")).toMatch(warning);
    }),
);

it.effect("warns if the second swap brings the first projection", () =>
  Effect.gen(function* () {
    const other = (name: string, projection = "") =>
      table("MergeTree", projection).replace("TABLE t", "TABLE " + name);
    const steps = (yield* read([
      T,
      other("u"),
      other("v", ", PROJECTION p (SELECT n ORDER BY n)"),
      "EXCHANGE TABLES t AND u",
      "EXCHANGE TABLES t AND v",
    ])).map((step, i) => ({
      ...step,
      path: `${Math.min(i, 1)}/migration.sql#0000000${i}`,
    }));
    const reviewed = yield* validateDeployment(steps);
    expect(review(steps[3]!, reviewed).warnings.join()).not.toMatch(/DELETE/);
    expect(review(steps[4]!, reviewed).warnings.join()).toMatch(
      /DELETE FROM t fails/,
    );
  }),
);

const server = (rows: (sql: string) => unknown[]) => ({
  rows: (sql: string) => Effect.succeed(rows(sql)),
  command: () => Effect.die("Unexpected write"),
  append: () => Effect.die("Unexpected write"),
});
const DROP = "ALTER TABLE t DROP PROJECTION p";
const U = T.replace("TABLE t", "TABLE u");
const ADD_U = ADD.replace("TABLE t", "TABLE u");
const SWAP = "EXCHANGE TABLES t AND u";
it.effect.each<readonly [string, string[], number, boolean, number[]]>([
  ["the drop ran before", [T, ADD, DROP, ADD], 3, false, [3]],
  ["this run drops it", [T, ADD, DROP, ADD], 2, false, []],
  ["this run drops it again", [T, ADD, DROP, ADD, DROP, ADD], 3, false, [3]],
  ["the table has no rows", [T, ADD, DROP, ADD], 3, true, []],
  ["another name", [T, ADD, DROP, ADD.replace("N p", "N q")], 3, false, []],
  [
    "there was nothing to drop",
    [T, DROP.replace("N p", "N IF EXISTS p"), ADD],
    2,
    false,
    [],
  ],
  [
    "nothing to add",
    [T, ADD, DROP, ADD, ADD.replace("p (", "IF NOT EXISTS p (")],
    4,
    false,
    [],
  ],
  ["a new table", [T, ADD, DROP, "DROP TABLE t", T, ADD], 5, false, []],
  // Only the table that is called t now is empty.
  ["swapped, now empty", [T, U, ADD, DROP, SWAP, ADD_U], 4, true, []],
  [
    "swapped, now with rows",
    [T, U, ADD_U, DROP.replace("t D", "u D"), SWAP, ADD],
    4,
    true,
    [5],
  ],
  [
    "renamed, now empty",
    [T, ADD, DROP, "RENAME TABLE t TO u", ADD_U],
    3,
    true,
    [],
  ],
])("names a projection of an earlier run: %s", ([, sql, ran, empty, noted]) =>
  Effect.gen(function* () {
    const steps = yield* read(sql);
    const { absent, idle } = yield* validateDeployment(steps);
    const pending = steps.slice(ran);
    const waiting = new Set(pending.map((s) => s.path));
    const notes = yield* reused(
      yield* additions(steps, absent, idle),
      pending,
      (path) => !waiting.has(path),
    ).pipe(
      Effect.provideService(
        Database,
        server(() => (empty ? [{ name: "t" }] : [])),
      ),
    );
    expect([...notes.keys()]).toEqual(noted.map((i) => `${i}/migration.sql`));
    for (const note of notes.values())
      expect(note).toContain("ALTER TABLE t CLEAR PROJECTION p after this");
  }),
);

it.effect("a projection does not hide a column with the same name", () =>
  Effect.gen(function* () {
    const steps = yield* read([
      T,
      "ALTER TABLE t ADD COLUMN x UInt8",
      "ALTER TABLE t DROP COLUMN x",
      "ALTER TABLE t DROP PROJECTION IF EXISTS x, ADD COLUMN x UInt8",
    ]);
    const { absent, idle } = yield* validateDeployment(steps);
    const added = yield* additions(steps, absent, idle);
    expect(added.get(steps[3]!.path)).toMatchObject([
      { kind: "column", name: "x", known: true },
    ]);
  }),
);

it.effect.each([
  ["p", "q", "71"],
  ["`p\\xFF`", "`q\\xFF`", "71ff"],
] as const)(
  "looks for files only of a projection that was there: %s",
  ([p, q, hex]) =>
    Effect.gen(function* () {
      const both = `ALTER TABLE t DROP PROJECTION IF EXISTS ${p}, DROP PROJECTION ${q}`;
      const steps = yield* read([T, ADD.replace("N p", "N " + q), both]);
      const { idle } = yield* validateDeployment(steps);
      const asked: unknown[] = [];
      const reason = yield* notCleaned(steps[2]!, idle).pipe(
        Effect.provideService(Database, {
          ...server(() => []),
          rows: (sql, parameters) =>
            Effect.sync(() => {
              if (sql.startsWith("SELECT engine"))
                return [{ engine: "MergeTree", empty: 0 }];
              asked.push(parameters?.hex);
              return [{ files: 0, running: 0, visible: 1, total: 1 }];
            }),
        }),
      );
      expect(reason).toBeUndefined();
      expect(new Set(asked)).toEqual(new Set([hex]));
    }),
);

it.effect("says that an older server cannot filter a projection", () =>
  Effect.gen(function* () {
    const where = "(SELECT n WHERE n > 1 ORDER BY n)";
    const steps = yield* read([
      table("MergeTree", `, PROJECTION p ${where}`),
      `ALTER TABLE t ADD PROJECTION q ${where}`,
      ADD.replace("N p", "N r"),
    ]);
    const at = (version: string) =>
      Effect.map(
        olderServer(steps).pipe(
          Effect.provideService(
            Database,
            server((sql) => (sql.includes("version()") ? [{ version }] : [])),
          ),
        ),
        (warnings) => [...warnings.values()].join(),
      );
    expect(yield* at("26.8.1")).toBe("");
    expect((yield* at("26.3.1")).match(/WHERE in a projection/g)).toHaveLength(
      2,
    );
  }),
);
