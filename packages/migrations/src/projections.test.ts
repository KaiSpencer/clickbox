import * as NodeServices from "@effect/platform-node/NodeServices";
import { Database } from "@clickbox/core";
import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { parseChanges } from "./generate.ts";
import { unmarked } from "@clickbox/core/exact";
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
// These look the same as text.
const [X, Y] = ["`p\\xFF`", "`p\uFFFD`"].map(
  (name) => (sql: string) => sql.replace(/PROJECTION p/, "PROJECTION " + name),
) as [(sql: string) => string, (sql: string) => string];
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
  ...["CLEAR", "MATERIALIZE"].flatMap((action): [string[], RegExp][] => {
    const sql = `ALTER TABLE t ${action} PROJECTION p`;
    return [
      // ClickHouse would accept a wrong name and do nothing.
      [[T, ADD, sql.replace("N p", "N q")], /No projection t\.q exists/],
      [
        [T, ADD, sql + ", ADD COLUMN c UInt8"],
        new RegExp(action + " PROJECTION must be in a statement of its own"),
      ],
      [[T, ADD, sql + " IN PARTITION 1"], /IN PARTITION/],
      ...[
        "mutations_sync = 2",
        "alter_sync = 2",
        "alter_sync=1, mutations_sync=2",
      ].map((set): [string[], RegExp] => [
        [T, ADD, `${sql} SETTINGS ${set}`],
        /cannot wait for all replicas\. Leave SETTINGS out, or use 1/,
      ]),
    ];
  }),
  // An older migration can have both, but building it could give wrong results.
  [
    [
      table(
        "ReplacingMergeTree",
        ", PROJECTION p (SELECT n ORDER BY n)",
        "deduplicate_merge_projection_mode = 'ignore'",
      ),
      BUILD,
    ],
    /can keep rows that a merge removes.*'rebuild' first/,
  ],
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
  [[T, ADD, BUILD + " SETTINGS mutations_sync = 1"], true, /can take hours/],
  [[T, BUILD.replace("N p", "N IF EXISTS p")], false, NOTHING],
  [[T, CLEAR.replace("N p", "N IF EXISTS p")], false, NOTHING],
  [[T, ADD, CLEAR], false, /slower until it is built again\.$/],
  [
    [T, ADD, BUILD, CLEAR],
    false,
    /throws away what MATERIALIZE PROJECTION in 2\/migration\.sql built.*Run MATERIALIZE PROJECTION again/,
  ],
  [[T, ADD, CLEAR, BUILD], true, /^(?!.*throws)/],
  [[T, X(ADD), Y(ADD), X(BUILD), Y(CLEAR)], false, /^(?!.*throws)/],
  [[T, X(ADD), Y(ADD), X(BUILD), X(CLEAR)], false, /throws away/],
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

it.effect("says whose mutation fails, and never how to kill it", () =>
  Effect.gen(function* () {
    const step = (yield* read([T, ADD, BUILD]))[2]!;
    const text = (other: boolean) =>
      keepsFailing(step, { is: "failed", id: "m.txt", reason: "x", other });
    expect(text(false)).toMatch(/keeps trying this statement.*m\.txt: x/);
    expect(text(true)).toMatch(/waits for an earlier mutation of t.*m\.txt: x/);
    for (const other of [true, false]) {
      expect(text(other)).not.toMatch(/KILL/);
      expect(text(other)).toMatch(/recovery#projections-of-stored-rows/);
    }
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
        server(() => (empty ? [{ name: "t", empty: 1 }] : [])),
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
    expect((yield* notes([T, ADD, DROP, ADD]))[3]).toMatch(covers);
    expect((yield* notes([T, ADD, BUILD]))[1]).not.toMatch(covers);
    // Somebody can apply the migrations between the two on their own.
    const apart = yield* read([T, ADD, BUILD]);
    const reviewed = yield* validateDeployment(apart);
    expect(review(apart[1]!, reviewed).warnings.join()).toMatch(covers);
    expect((yield* notes([T, ADD, CLEAR]))[1]).toMatch(covers);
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
  [
    "after a swap that names it second",
    [ADD, "EXCHANGE TABLES u AND t", CLEAR.replace("E t", "E u")],
    true,
  ],
  [
    "for a table that takes the name of a dropped one",
    [ADD, ADD_U, "DROP TABLE t", "RENAME TABLE u TO t", CLEAR],
    false,
  ],
  ["before the table is dropped", [ADD, CLEAR, "DROP TABLE t"], true],
  [
    "before an ADD that changes nothing",
    [
      ADD,
      CLEAR,
      ADD.replace("p (", "IF NOT EXISTS p (") + ", ADD COLUMN c Int8",
    ],
    true,
  ],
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
    const steps = together(plain, 2);
    const { absent, idle } = yield* validateDeployment(steps);
    if (change) {
      Object.assign(steps[change[0]]!, change[1]);
      if (change[0] === 2)
        for (const step of steps.slice(2)) Object.assign(step, change[1]);
    }
    const cleared = yield* clearedLater(steps.slice(2), absent, idle);
    expect(cleared.has(steps[2]!.path + " p")).toBe(settled);
  }),
);

it.effect("a CLEAR settles no note for a name that only looks the same", () =>
  Effect.gen(function* () {
    const steps = together(
      yield* read([
        T,
        X(ADD),
        Y(ADD),
        X(DROP),
        Y(DROP),
        X(ADD),
        Y(ADD),
        Y(CLEAR),
      ]),
      5,
    );
    const { absent, idle } = yield* validateDeployment(steps);
    const pending = steps.slice(5);
    const cleared = yield* clearedLater(pending, absent, idle);
    expect(cleared.size).toBe(1);
    const notes = yield* reused(
      yield* additions(steps, absent, idle),
      pending,
      (path) => !pending.some((step) => step.path === path),
      cleared,
    ).pipe(
      Effect.provideService(
        Database,
        server(() => [{ name: "t", empty: 0 }]),
      ),
    );
    expect([...notes.values()].map((note) => unmarked(note))).toEqual([
      expect.stringContaining("CLEAR PROJECTION `p\\xFF`"),
    ]);
  }),
);

// CLEAR waits for one server only, and others can still have old files.
it.effect.each<readonly [string, object[], boolean, number]>([
  ["a table with one copy", [{ name: "t", empty: 0 }], true, 0],
  ["one without a CLEAR", [{ name: "t", empty: 0 }], false, 1],
  ["an empty one", [{ name: "t", empty: 1 }], false, 0],
  // The query leaves out replicated tables, whether they are empty or not.
  ["one that is replicated or hidden", [], true, 1],
])("settles the note for %s", ([, tables, clears, count]) =>
  Effect.gen(function* () {
    const steps = together(
      yield* read([T, ADD, DROP, ADD, clears ? CLEAR : BUILD]),
      3,
    );
    const { absent, idle } = yield* validateDeployment(steps);
    const pending = steps.slice(3);
    const notes = yield* reused(
      yield* additions(steps, absent, idle),
      pending,
      (path) => !pending.some((step) => step.path === path),
      yield* clearedLater(pending, absent, idle),
    ).pipe(
      Effect.provideService(
        Database,
        server(() => tables),
      ),
    );
    expect(notes.size).toBe(count);
  }),
);

it.effect("says that CLEAR can change how queries behave", () =>
  Effect.gen(function* () {
    const step = (yield* read([T, ADD, CLEAR]))[2]!;
    expect(classify(step)).toMatchObject({
      compatibility: "behavioral",
      dataImpact: "none",
      approval: false,
    });
  }),
);

it.effect("tells a finished CLEAR from a finished MATERIALIZE", () =>
  Effect.gen(function* () {
    const step = (yield* read([T, ADD, CLEAR]))[2]!;
    const state = (command: string, of = step) =>
      partsState(of, "a:m7:b").pipe(
        Effect.map((found) => found.is),
        Effect.provideService(
          Database,
          server((sql) =>
            sql.includes("FROM system.mutations")
              ? [
                  {
                    n: "8",
                    id: "mutation_8.txt",
                    command,
                    done: 1,
                    killed: 0,
                    left: 0,
                    reason: "",
                  },
                ]
              : [],
          ),
        ),
      );
    expect(yield* state("(CLEAR PROJECTION p)")).toBe("done");
    expect(yield* state("(MATERIALIZE PROJECTION p)")).toBe("unknown");
    expect(yield* state("(DROP PROJECTION p)")).toBe("unknown");
    // The server prints the byte itself, so it is read as hex.
    const exact = (yield* read([T, X(ADD), X(CLEAR)]))[2]!;
    const hex = Buffer.from("(CLEAR PROJECTION `p\xff`)", "latin1");
    expect(yield* state("\0" + hex.toString("hex"), exact)).toBe("done");
    expect(yield* state(Y("(CLEAR PROJECTION p)"), exact)).toBe("unknown");
  }),
);

type Row = {
  n: string;
  command: string;
  done: number;
  killed?: number;
  reason?: string;
};
it.effect.each<readonly [string, Row[], string | undefined, boolean, object]>([
  [
    "finished",
    [{ n: "8", command: "(MATERIALIZE PROJECTION IF EXISTS `p`)", done: 1 }],
    undefined,
    false,
    { is: "done" },
  ],
  [
    "an earlier one",
    [{ n: "7", command: "(MATERIALIZE PROJECTION p)", done: 1 }],
    undefined,
    false,
    { is: "unknown" },
  ],
  [
    "another name",
    [{ n: "8", command: "(MATERIALIZE PROJECTION q)", done: 1 }],
    undefined,
    false,
    { is: "unknown" },
  ],
  [
    "another action",
    [{ n: "8", command: "(CLEAR PROJECTION p)", done: 1 }],
    undefined,
    false,
    { is: "unknown" },
  ],
  [
    "a DROP",
    [{ n: "8", command: "(DROP PROJECTION p)", done: 1 }],
    undefined,
    false,
    { is: "unknown" },
  ],
  [
    "one partition",
    [{ n: "8", command: "(MATERIALIZE PROJECTION p IN PARTITION 1)", done: 1 }],
    undefined,
    false,
    { is: "unknown" },
  ],
  [
    "running",
    [{ n: "8", command: "(MATERIALIZE PROJECTION p)", done: 0 }],
    undefined,
    true,
    { is: "running" },
  ],
  // ClickHouse Cloud keeps these in the list.
  [
    "killed on Cloud",
    [{ n: "8", command: "(MATERIALIZE PROJECTION p)", done: 1, killed: 1 }],
    "ExceptionWhileProcessing",
    false,
    { is: "stopped" },
  ],
  // This request can still arrive.
  [
    "killed on Cloud, maybe the one of somebody else",
    [{ n: "8", command: "(MATERIALIZE PROJECTION p)", done: 1, killed: 1 }],
    undefined,
    false,
    { is: "unknown" },
  ],
  ["killed", [], "ExceptionBeforeStart", false, { is: "stopped" }],
  ["killed, with the answer", [], undefined, true, { is: "stopped" }],
  ["finished, in the log", [], "QueryFinish", false, { is: "done" }],
  [
    "held up by an earlier one",
    [
      { n: "3", command: "(UPDATE x = 1 WHERE 1)", done: 0, reason: "broken" },
      { n: "8", command: "(MATERIALIZE PROJECTION p)", done: 0 },
    ],
    undefined,
    false,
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
    true,
    { is: "failed", id: "mutation_8.txt", other: false },
  ],
  [
    "a later one fails",
    [
      { n: "8", command: "(MATERIALIZE PROJECTION p)", done: 0 },
      { n: "9", command: "(UPDATE x = 1 WHERE 1)", done: 0, reason: "broken" },
    ],
    undefined,
    false,
    { is: "running" },
  ],
])("tells how a mutation ended: %s", ([, rows, logged, refused, expected]) =>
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
              left: 1,
              ...row,
              id: `mutation_${row.n}.txt`,
            })),
    );
    expect(
      yield* partsState(step, "a:m7:b", refused).pipe(
        Effect.provideService(Database, db),
      ),
    ).toMatchObject(expected);
  }),
);

it.effect("gives up on a mutation that it cannot find", () =>
  Effect.gen(function* () {
    const step = (yield* read([T, ADD, BUILD]))[2]!;
    const state = yield* awaitParts(step, "a:m7:b", false, 0).pipe(
      Effect.provideService(
        Database,
        server(() => []),
      ),
    );
    expect(state).toEqual({ is: "unknown" });
  }),
);

it.effect("gives the size of a table only if this run leaves it in place", () =>
  Effect.gen(function* () {
    const sizes = Effect.fnUntraced(function* (
      sql: string[],
      ran: number,
      requires?: string,
    ) {
      const steps = (yield* read(sql)).map((step) => ({
        ...step,
        ...(requires && { requires }),
      }));
      const notes = yield* readsStored(steps.slice(ran)).pipe(
        Effect.provideService(Database, {
          ...server(() => []),
          rows: (_, parameters) =>
            Effect.succeed([
              { stored: "1000", bytes: `9 GiB in ${parameters?.table}` },
            ]),
        }),
      );
      return [...notes.values()].join();
    });
    const size = "Before this run, t has 1,000 rows, 9 GiB in t compressed.";
    expect(yield* sizes([T, ADD, BUILD], 1)).toBe(size);
    expect(yield* sizes([T, U, ADD, BUILD, ADD_U], 1)).toBe(size);
    for (const sql of [
      [T, ADD, BUILD],
      // It can name an older table, whose rows Clickbox does not know.
      [T.replace("TABLE t", "TABLE IF NOT EXISTS t"), ADD, BUILD],
      [SWAP, ADD, BUILD],
      ["EXCHANGE TABLES u AND t", ADD, BUILD],
      ["RENAME TABLE t TO v", T, ADD, BUILD],
      ["RENAME TABLE v TO t", ADD, BUILD],
      // Views carry these rows on, so any table can get them.
      ["INSERT INTO u VALUES (1, 1)", ADD, BUILD],
      ["CREATE MATERIALIZED VIEW w TO u AS SELECT id, n FROM v", ADD, BUILD],
    ])
      expect(yield* sizes(sql, 0)).toBe("");
    expect(yield* sizes([ADD, BUILD], 0, "job")).toBe("");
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
