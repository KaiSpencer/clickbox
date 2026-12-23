import * as NodeServices from "@effect/platform-node/NodeServices";
import { Database } from "@clickbox/core";
import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { parseChanges } from "./generate.ts";
import { additions, clearedLater, notCleaned, reused } from "./leftovers.ts";
import { classify } from "./model.ts";
import { olderServer } from "./older-server.ts";
import {
  awaitParts,
  keepsFailing,
  mutationsBefore,
  partsState,
  readsStored,
} from "./projection-parts.ts";
import { review } from "./review.ts";
import { validateDeployment } from "./validate.ts";

const table = (engine: string, projections = "", settings = "") =>
  `CREATE TABLE t (id UInt32, n UInt32${projections}) ENGINE=${engine}${engine === "Memory" ? "" : " ORDER BY id"}${settings && " SETTINGS " + settings}`;
const T = table("MergeTree");
const ADD = "ALTER TABLE t ADD PROJECTION p (SELECT n ORDER BY n)";
const DROP = "ALTER TABLE t DROP PROJECTION p";
const CLEAR = "ALTER TABLE t CLEAR PROJECTION p";
const BUILD = "ALTER TABLE t MATERIALIZE PROJECTION p";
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
  ...["CLEAR", "MATERIALIZE"].flatMap((action): [string[], RegExp][] => [
    // ClickHouse would accept a wrong name and do nothing.
    [
      [T, ADD, `ALTER TABLE t ${action} PROJECTION q`],
      /No projection t\.q exists/,
    ],
    [
      [T, ADD, `ALTER TABLE t ${action} PROJECTION p, ADD COLUMN c UInt8`],
      new RegExp(action + " PROJECTION must be in a statement of its own"),
    ],
    [
      [T, ADD, `ALTER TABLE t ${action} PROJECTION p IN PARTITION 1`],
      /IN PARTITION/,
    ],
  ]),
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
  [[T, ADD, BUILD], true, /can take hours.*free disk space/],
  [[T, ADD, CLEAR], false, /slower until it is built again\.$/],
  [[T, BUILD.replace("N p", "N IF EXISTS p")], false, NOTHING],
  [[T, CLEAR.replace("N p", "N IF EXISTS p")], false, NOTHING],
  [
    [T, ADD, BUILD, CLEAR],
    false,
    /throws away what MATERIALIZE PROJECTION in 2\/migration\.sql built.*Run MATERIALIZE PROJECTION again/,
  ],
  [[T, ADD, CLEAR, BUILD], true, /^(?!.*throws)/],
  // The table takes its projections along.
  [
    [T, ADD, BUILD, "RENAME TABLE t TO u", CLEAR.replace("E t", "E u")],
    false,
    /throws away/,
  ],
  [[T, ADD, BUILD, DROP, ADD, CLEAR], false, /^(?!.*throws)/],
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

it.effect("suggests to kill only the mutation of the statement itself", () =>
  Effect.gen(function* () {
    const step = (yield* read([T, ADD, BUILD]))[2]!;
    const text = (other: boolean) =>
      keepsFailing(step, {
        is: "failed",
        id: "m.txt",
        reason: "x",
        database: "app",
        command: "(MATERIALIZE PROJECTION `it's`)",
        other,
      });
    // It must not hit anything else if somebody runs it in another database.
    expect(text(false)).toContain(
      "KILL MUTATION WHERE database = 'app' AND table = 't' AND mutation_id = 'm.txt' AND command = '(MATERIALIZE PROJECTION `it\\'s`)'.",
    );
    expect(text(true)).not.toMatch(/KILL/);
    expect(text(true)).toMatch(/earlier mutation of t, m\.txt, which fails: x/);
  }),
);

it.effect("keeps the note of a projection that a swap took away", () =>
  Effect.gen(function* () {
    const steps = together(
      yield* read([
        T,
        U.replace(") ENGINE", ", PROJECTION p (SELECT n ORDER BY n)) ENGINE"),
        ADD,
        SWAP,
        BUILD,
      ]),
      1,
    );
    const reviewed = yield* validateDeployment(steps);
    expect(review(steps[2]!, reviewed).warnings.join()).toMatch(
      /only rows that are inserted from now on/,
    );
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

it.effect("looks for files only of a projection that was there", () =>
  Effect.gen(function* () {
    const both = "ALTER TABLE t DROP PROJECTION IF EXISTS p, DROP PROJECTION q";
    const steps = yield* read([T, ADD.replace("N p", "N q"), both]);
    const { idle } = yield* validateDeployment(steps);
    const asked: unknown[] = [];
    const reason = yield* notCleaned(steps[2]!, idle).pipe(
      Effect.provideService(Database, {
        ...server(() => []),
        rows: (sql, parameters) =>
          Effect.sync(() => {
            if (sql.startsWith("SELECT engine"))
              return [{ engine: "MergeTree", empty: 0 }];
            asked.push(parameters?.name);
            return [{ files: 0, running: 0, visible: 1, total: 1 }];
          }),
      }),
    );
    expect(reason).toBeUndefined();
    expect(new Set(asked)).toEqual(new Set(["q"]));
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

// The statements of one migration, from the given ones on.
const together = (steps: Effect.Success<ReturnType<typeof read>>, from = 1) =>
  steps.map((step, i) => ({
    ...step,
    path: `${Math.min(i, from)}/migration.sql#0000000${i}`,
    digest: String(Math.min(i, from)),
  }));

it.effect("says how to build a projection only if nothing here does", () =>
  Effect.gen(function* () {
    const notes = Effect.fnUntraced(function* (sql: string[]) {
      const steps = together(yield* read(sql));
      const reviewed = yield* validateDeployment(steps);
      return steps.map((s) => review(s, reviewed).warnings.join(" "));
    });
    const covers = /only rows that are inserted from now on/;
    expect((yield* notes([T, ADD, CLEAR]))[1]).toMatch(covers);
    expect((yield* notes([T, ADD, BUILD]))[1]).not.toMatch(covers);
    expect((yield* notes([T, ADD, BUILD, CLEAR]))[3]).toMatch(
      /Write CLEAR PROJECTION before it/,
    );
  }),
);

const COPY = "INSERT INTO u SELECT * FROM t";
it.effect.each<
  readonly [string, string[], boolean, (readonly [number, object])?]
>([
  ["right after it", [ADD, CLEAR], true],
  ["after it is built", [ADD, BUILD, CLEAR, BUILD], true],
  ["before the last ADD", [ADD, CLEAR, DROP, ADD], false],
  ["after the last ADD", [ADD, DROP, ADD, CLEAR], true],
  [
    "another projection",
    [ADD, ADD.replace("N p", "N q"), CLEAR.replace("N p", "N q")],
    false,
  ],
  ["another table", [ADD, ADD_U, CLEAR.replace("E t", "E u")], false],
  ["after a swap", [ADD, SWAP, CLEAR.replace("E t", "E u")], true],
  ["the other table of a swap", [ADD, SWAP, ADD, CLEAR], false],
  [
    "after a rename",
    [ADD, "RENAME TABLE t TO v", CLEAR.replace("E t", "E v")],
    true,
  ],
  [
    "after a backfill",
    [ADD, CLEAR],
    false,
    [3, { requires: "job", digest: "x" }],
  ],
  [
    "after a backfill that several actions wait for",
    [ADD, "ALTER TABLE t ADD COLUMN x UInt8, ADD COLUMN y UInt8", CLEAR],
    false,
    [3, { requires: "job", digest: "x" }],
  ],
  ["both after a backfill", [ADD, CLEAR], true, [2, { requires: "job" }]],
  [
    "after a copy",
    [ADD, COPY, CLEAR],
    false,
    [3, { copy: "t", kind: "insert" }],
  ],
])("a CLEAR of the same run settles the note: %s", ([, sql, settled, change]) =>
  Effect.gen(function* () {
    const plain = yield* read(
      [T, U, ...sql].map((s) => (s === COPY ? ADD_U : s)),
    );
    const { absent, idle } = yield* validateDeployment(plain);
    const steps = together(plain, 2);
    if (change) {
      Object.assign(steps[change[0]]!, change[1]);
      if (change[0] === 2)
        for (const step of steps.slice(2)) Object.assign(step, change[1]);
    }
    const cleared = yield* clearedLater(steps.slice(2), absent, idle);
    expect(cleared.has(steps[2]!.path + " p")).toBe(settled);
  }),
);

type Row = {
  n: string;
  command: string;
  done: number;
  killed?: number;
  reason?: string;
};
it.effect.each<
  readonly [string, Row[], string | undefined, "failed" | undefined, object]
>([
  [
    "finished",
    [{ n: "8", command: "(MATERIALIZE PROJECTION IF EXISTS `p`)", done: 1 }],
    undefined,
    undefined,
    { is: "done" },
  ],
  [
    "an earlier one",
    [{ n: "7", command: "(MATERIALIZE PROJECTION p)", done: 1 }],
    undefined,
    undefined,
    { is: "unknown" },
  ],
  [
    "another name",
    [{ n: "8", command: "(MATERIALIZE PROJECTION q)", done: 1 }],
    undefined,
    undefined,
    { is: "unknown" },
  ],
  [
    "another action",
    [{ n: "8", command: "(CLEAR PROJECTION p)", done: 1 }],
    undefined,
    undefined,
    { is: "unknown" },
  ],
  [
    "one partition",
    [{ n: "8", command: "(MATERIALIZE PROJECTION p IN PARTITION 1)", done: 1 }],
    undefined,
    undefined,
    { is: "unknown" },
  ],
  [
    "running",
    [{ n: "8", command: "(MATERIALIZE PROJECTION p)", done: 0 }],
    undefined,
    "failed",
    { is: "running" },
  ],
  // ClickHouse Cloud keeps these in the list.
  [
    "killed on Cloud",
    [{ n: "8", command: "(MATERIALIZE PROJECTION p)", done: 1, killed: 1 }],
    undefined,
    undefined,
    { is: "stopped" },
  ],
  ["killed", [], "ExceptionBeforeStart", undefined, { is: "stopped" }],
  ["killed, with the answer", [], undefined, "failed", { is: "stopped" }],
  ["finished, in the log", [], "QueryFinish", undefined, { is: "done" }],
  [
    "held up by an earlier one",
    [
      { n: "3", command: "(UPDATE x = 1 WHERE 1)", done: 0, reason: "broken" },
      { n: "8", command: "(MATERIALIZE PROJECTION p)", done: 0 },
    ],
    undefined,
    undefined,
    { is: "failed", id: "mutation_3.txt", reason: "broken", other: true },
  ],
  [
    "failing itself",
    [
      {
        n: "8",
        command: "(MATERIALIZE PROJECTION p)",
        done: 0,
        reason: "broken",
      },
    ],
    undefined,
    "failed",
    { is: "failed", id: "mutation_8.txt", other: false },
  ],
  [
    "a later one fails",
    [
      { n: "8", command: "(MATERIALIZE PROJECTION p)", done: 0 },
      { n: "9", command: "(UPDATE x = 1 WHERE 1)", done: 0, reason: "broken" },
    ],
    undefined,
    undefined,
    { is: "running" },
  ],
])("tells how a mutation ended: %s", ([, rows, logged, answer, expected]) =>
  Effect.gen(function* () {
    const step = (yield* read([T, ADD, BUILD]))[2]!;
    const db = server((sql) =>
      sql.includes("system.query_log")
        ? logged
          ? [{ type: logged, matches: 1 }]
          : []
        : sql.includes("system.processes")
          ? []
          : rows.map((row) => ({
              killed: 0,
              reason: "",
              database: "app",
              replicated: 0,
              left: 1,
              ...row,
              id: `mutation_${row.n}.txt`,
            })),
    );
    expect(
      yield* partsState(step, "a:m7:b", answer).pipe(
        Effect.provideService(Database, db),
      ),
    ).toMatchObject(expected);
  }),
);

it.effect("gives up on a mutation that it cannot find", () =>
  Effect.gen(function* () {
    const step = (yield* read([T, ADD, BUILD]))[2]!;
    const state = yield* awaitParts(step, "a:m7:b", undefined, 0).pipe(
      Effect.provideService(
        Database,
        server(() => []),
      ),
    );
    expect(state).toEqual({ is: "unknown" });
  }),
);

it.effect("asks for the size of the table that has the rows now", () =>
  Effect.gen(function* () {
    const sizes = Effect.fnUntraced(function* (sql: string[], ran: number) {
      const steps = yield* read(sql);
      const reviewed = yield* validateDeployment(steps);
      const asked: unknown[] = [];
      yield* readsStored(steps, steps.slice(ran), reviewed).pipe(
        Effect.provideService(Database, {
          ...server(() => []),
          rows: (_, parameters) =>
            Effect.sync(() => {
              asked.push([parameters?.table, parameters?.all]);
              return [];
            }),
        }),
      );
      return asked;
    });
    expect(yield* sizes([T, ADD, BUILD], 2)).toEqual([["t", "0"]]);
    expect(yield* sizes([T, ADD, ADD.replace("N p", "N q"), BUILD], 2)).toEqual(
      [["t", "0"]],
    );
    // Parts can still have an earlier projection with this name.
    expect(yield* sizes([T, ADD, BUILD], 1)).toEqual([["t", "1"]]);
    expect(yield* sizes([T, U, ADD_U, SWAP, BUILD], 2)).toEqual([["u", "1"]]);
    expect(yield* sizes([T, ADD, BUILD], 0)).toEqual([]);
    const again = T.replace("TABLE t", "TABLE IF NOT EXISTS t");
    expect(yield* sizes([T, again, ADD, BUILD], 1)).toEqual([["t", "1"]]);
    // The new table takes over the name of the one that has the rows.
    const away = ["RENAME TABLE t TO v", T];
    const [addV, buildV] = [ADD, BUILD].map((s) => s.replace("E t", "E v"));
    expect(yield* sizes([T, ...away, addV!, buildV!], 1)).toEqual([["t", "1"]]);
    expect(yield* sizes([T, ...away, ADD, BUILD], 1)).toEqual([]);
    expect(yield* sizes([T, U, SWAP, ADD, BUILD, SWAP, ADD, BUILD], 1)).toEqual(
      [["t", "1"]],
    );
    const nothing = ADD.replace("p (", "IF NOT EXISTS p (");
    for (const sql of [nothing, nothing + ", ADD COLUMN c UInt8"])
      expect(yield* sizes([T, ADD, sql, BUILD], 2)).toEqual([["t", "0"]]);
  }),
);

it.effect("refuses a projection that somebody dropped by hand", () =>
  Effect.gen(function* () {
    const step = (yield* read([T, ADD, BUILD]))[2]!;
    const before = (present: number) =>
      mutationsBefore(step).pipe(
        Effect.provideService(
          Database,
          server(() => [{ present, last: "7" }]),
        ),
      );
    expect(yield* before(1)).toEqual({ mark: "m7" });
    expect((yield* before(0)).refused).toMatch(
      /has no projection p on this server/,
    );
  }),
);

it.effect.each<readonly [string, string[], number, RegExp, number?]>([
  ["its columns", [T, ADD, BUILD], 0, / rows, 1\.00 KiB compressed/],
  ["its columns and small parts", [T, ADD, BUILD], 0, / rows, up to 1\.00/, 5],
  [
    "every column",
    [T, ADD.replace("SELECT n", "SELECT *"), BUILD],
    0,
    / rows, 9\.00 GiB compressed/,
  ],
  // Some rows have no stored value, so it can come from another column.
  ["a missing column", [T, ADD, BUILD], 1, / rows, up to 9\.00 GiB/],
  [
    "a column renamed in this run",
    [
      T,
      "ALTER TABLE t RENAME COLUMN n TO m",
      ADD.replace("SELECT n ORDER BY n", "SELECT m ORDER BY m"),
      BUILD,
    ],
    0,
    / rows, up to 9\.00 GiB/,
  ],
])("gives the size of %s", ([, sql, missing, expected, compact = 0]) =>
  Effect.gen(function* () {
    const steps = yield* read(sql);
    const reviewed = yield* validateDeployment(steps);
    const notes = yield* readsStored(steps, steps.slice(1), reviewed).pipe(
      Effect.provideService(
        Database,
        server(() => [
          {
            parts: "1",
            stored: "1000",
            missing,
            compact,
            size: "1.00 KiB",
            total: "9.00 GiB",
          },
        ]),
      ),
    );
    expect([...notes.values()].join()).toMatch(expected);
  }),
);

it.effect.each<
  readonly [string, number, string, "finished" | undefined, string]
>([
  [" SETTINGS mutations_sync = 2", 1, "", undefined, "elsewhere"],
  [" SETTINGS mutations_sync = 2", 1, "active", undefined, "running"],
  [" SETTINGS mutations_sync = 2", 1, "QueryFinish", undefined, "done"],
  [" SETTINGS mutations_sync = 2", 1, "", "finished", "done"],
  // Another replica did not finish in time, for example.
  [
    " SETTINGS mutations_sync = 2",
    1,
    "ExceptionWhileProcessing",
    undefined,
    "stopped",
  ],
  [" SETTINGS mutations_sync = 2", 0, "", undefined, "done"],
  [" SETTINGS mutations_sync = 1", 1, "", undefined, "done"],
  // This one does not decide what the statement waits for.
  [" SETTINGS alter_sync = 2", 1, "", undefined, "done"],
])(
  "waits for all replicas if the statement does: %s, %s, %s, %s",
  ([settings, replicated, logged, answer, expected]) =>
    Effect.gen(function* () {
      const step = (yield* read([T, ADD, BUILD + settings]))[2]!;
      const db = server((sql) =>
        sql.includes("system.query_log")
          ? logged && logged !== "active"
            ? [{ type: logged, matches: 1 }]
            : []
          : sql.includes("system.processes")
            ? logged === "active"
              ? [{ 1: 1 }]
              : []
            : [
                {
                  n: "8",
                  id: "mutation_8.txt",
                  command: "(MATERIALIZE PROJECTION p)",
                  done: 1,
                  killed: 0,
                  left: 0,
                  reason: "",
                  database: "app",
                  replicated,
                },
              ],
      );
      const state = yield* partsState(step, "a:m7:b", answer).pipe(
        Effect.provideService(Database, db),
      );
      expect(state.is).toBe(expected);
    }),
);
