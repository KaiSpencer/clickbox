import * as Effect from "effect/Effect";
import { expect, it } from "@effect/vitest";
import { adaptLocal } from "./adapt.ts";
import { parseChanges } from "./generate.ts";
import { portable } from "./portable.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { storedView } from "./objects.ts";
import {
  plainSteps,
  refuseReplicatedLive,
  refuseReplicatedSteps,
  replicatedState,
  withReplicated,
} from "./replicated.ts";
import { validateDeployment, validateReplay } from "./validate.ts";

const table = (engine: string, name = "events") =>
  `CREATE TABLE ${name} (id UInt64, ver UInt64, sign Int8) ENGINE = ${engine} ORDER BY id;`;
const keeper = "'/clickhouse/tables/{uuid}/{shard}', '{replica}'";
const parse = (...sql: string[]) =>
  Effect.scoped(parseChanges(sql)).pipe(Effect.provide(NodeServices.layer));
const reason = (...sql: string[]) =>
  parse(...sql).pipe(
    Effect.flatMap((steps) => Effect.flip(validateReplay(steps))),
    Effect.map((error) => String((error as { reason?: string }).reason)),
  );

const engines = [
  ["ReplicatedMergeTree", ""],
  ["ReplicatedReplacingMergeTree", "ver"],
  ["ReplicatedSummingMergeTree", "ver"],
  ["ReplicatedAggregatingMergeTree", ""],
  ["ReplicatedCollapsingMergeTree", "sign"],
  ["ReplicatedVersionedCollapsingMergeTree", "sign, ver"],
] as const;

it.effect.each(engines)("replays %s(%s) and gives it back", ([name, args]) =>
  Effect.gen(function* () {
    const written = args ? `${name}(${args})` : name;
    const steps = yield* parse(table(written));
    yield* validateReplay(steps);
    const [plain] = yield* plainSteps(steps);
    expect(plain!.sql.trim()).toBe(table(written.replace("Replicated", "")));
    const snapshot = [
      {
        name: "events",
        engine: name.replace("Replicated", ""),
        sql: plain!.sql,
        columns: [],
      },
    ];
    expect(yield* withReplicated(snapshot, steps)).toEqual([
      { ...snapshot[0], engine: name, sql: steps[0]!.sql },
    ]);
    // What a server shows for it is the same definition.
    const live = table(
      `${name}(${[keeper, ...(args ? [args] : [])].join(", ")})`,
      "app.events",
    ).slice(0, -1);
    expect(yield* portable(live, "app", name)).toEqual({
      sql: table(written),
      engine: name,
    });
  }),
);

it.effect.each([
  "ReplicatedMergeTree('/t/events', '{replica}')",
  `ReplicatedMergeTree(${keeper})`,
  `ReplicatedReplacingMergeTree(${keeper}, ver)`,
  "ReplicatedMergeTree(concat('/t', '/events'), 'one')",
  "ReplicatedReplacingMergeTree(concat('/t', '/events'), 'one', ver)",
  "ReplicatedReplacingMergeTree(('/t/events'), 'one', ver)",
])("refuses the Keeper path in %s", (engine) =>
  Effect.gen(function* () {
    const name = engine.slice(0, engine.indexOf("("));
    expect(yield* reason(table(engine))).toMatch(
      `Table events has its own path or replica name in Keeper. Clickbox supports only the ones that ClickHouse chooses, so write ENGINE = ${name} without them.`,
    );
  }),
);

it.effect.each([
  "ReplicatedMergeTree ORDER BY (id, ver)",
  "ReplicatedMergeTree() ORDER BY (id, ver)",
  "ReplicatedReplacingMergeTree ORDER BY (id, ver)",
  "ReplicatedSummingMergeTree((ver, sign)) ORDER BY id",
  "ReplicatedSummingMergeTree(tuple(ver, sign)) ORDER BY id",
])("finds no Keeper path in %s", (engine) =>
  Effect.gen(function* () {
    const sql = table("X").replace("X ORDER BY id", engine);
    const [plain] = yield* plainSteps(yield* parse(sql));
    expect(plain!.sql.trim()).toBe(sql.replace("Replicated", ""));
  }),
);

it.effect("still analyses the Keeper paths of other tools", () =>
  Effect.gen(function* () {
    const steps = yield* parse(
      table("ReplicatedReplacingMergeTree('/t/events', 'one', ver)"),
    );
    const { local, adaptations } = yield* adaptLocal(steps);
    expect(local[0]!.sql.trim()).toBe(table("ReplacingMergeTree(ver)"));
    expect(adaptations).toEqual([
      "events: ReplicatedReplacingMergeTree → ReplacingMergeTree (replication unverified)",
    ]);
  }),
);

it.effect("follows the table when it is renamed, dropped and replaced", () =>
  Effect.gen(function* () {
    const steps = yield* parse(
      table("ReplicatedMergeTree"),
      "RENAME TABLE events TO old;",
      table("MergeTree"),
      // Does nothing, because the table exists.
      table("ReplicatedMergeTree", "IF NOT EXISTS events"),
      table("ReplicatedMergeTree", "gone"),
      "DROP TABLE gone;",
      table("MergeTree", "gone"),
    );
    const snapshot = ["events", "gone", "old"].map((name) => ({
      name,
      engine: "MergeTree",
      sql: table("MergeTree", name),
      columns: [],
    }));
    const restored = yield* withReplicated(snapshot, steps);
    expect(restored.map((t) => [t.name, t.engine])).toEqual([
      ["events", "MergeTree"],
      ["gone", "MergeTree"],
      ["old", "ReplicatedMergeTree"],
    ]);
  }),
);

it.effect("leaves the word alone outside the engine", () =>
  Effect.gen(function* () {
    const sql =
      "CREATE TABLE engine (id UInt64 DEFAULT 1 COMMENT 'ENGINE = ReplicatedMergeTree') ENGINE = MergeTree ORDER BY id /* ReplicatedMergeTree */;";
    const steps = yield* parse(sql);
    expect(yield* plainSteps(steps)).toEqual(steps);
    yield* validateDeployment(steps);
  }),
);

it.effect("reads the engine clause, and not a column named engine", () =>
  Effect.gen(function* () {
    const create = (engine: string) =>
      `CREATE TABLE engine (engine UInt64, ReplicatedMergeTree UInt64, MergeTree UInt64) ENGINE ${engine} ORDER BY engine = ReplicatedMergeTree;`;
    const plain = yield* parse(create("MergeTree"));
    expect(yield* plainSteps(plain)).toEqual(plain);
    const steps = yield* parse(create("ReplicatedMergeTree"));
    expect((yield* plainSteps(steps))[0]!.sql.trim()).toBe(create("MergeTree"));
  }),
);

it.effect.each<readonly [string, string, string]>([
  ["a comment", "/* ENGINE = X */ (id UInt64) /* ENGINE = X */", ""],
  ["a line comment", "(id UInt64) -- ENGINE = X\n", ""],
  ["a string", "(id UInt64 COMMENT 'ENGINE = X')", " COMMENT ') ENGINE = X'"],
  ["a quoted name", "(id UInt64, `) ENGINE = X` UInt64)", ""],
  ["a default", "(id UInt64, s String DEFAULT concat(') ENGINE = X', ''))", ""],
])("skips an ENGINE in %s", ([, columns, rest]) =>
  Effect.gen(function* () {
    const create = (engine: string, other: string) =>
      `CREATE TABLE t ${columns.replaceAll("X", other)} ENGINE = ${engine} ORDER BY id${rest.replaceAll("X", other)};`;
    const plain = yield* parse(create("MergeTree", "ReplicatedMergeTree"));
    expect(yield* plainSteps(plain)).toEqual(plain);
    const steps = yield* parse(create("ReplicatedMergeTree", "Memory"));
    expect((yield* plainSteps(steps))[0]!.sql.trim()).toBe(
      create("MergeTree", "Memory"),
    );
  }),
);

it.effect("refuses to swap or replace a replicated table, and says why", () =>
  Effect.gen(function* () {
    const next = table("MergeTree", "next");
    expect(
      yield* reason(
        table("ReplicatedMergeTree"),
        next,
        "EXCHANGE TABLES next AND events;",
      ),
    ).toMatch(/EXCHANGE TABLES for replicated tables, such as events.*RENAME/);
    expect(
      yield* reason(
        table("ReplicatedMergeTree"),
        next,
        "CREATE MATERIALIZED VIEW v REFRESH EVERY 1 HOUR TO events AS SELECT id, ver, sign FROM next;",
      ),
    ).toMatch(/View v replaces the replicated table events.*APPEND/);
  }),
);

it.effect.each([
  [/own path or replica name/, [table("ReplicatedMergeTree('/custom', 'r')")]],
  [
    /EXCHANGE TABLES.*RENAME TABLE/,
    [
      table("ReplicatedMergeTree"),
      table("MergeTree", "next"),
      "EXCHANGE TABLES events AND next;",
    ],
  ],
  [
    /View v replaces.*APPEND/,
    [
      table("ReplicatedMergeTree"),
      "CREATE MATERIALIZED VIEW v REFRESH EVERY 1 HOUR TO events AS SELECT 1 AS id;",
    ],
  ],
] as const)("a plan names what it can never deploy: %s", ([expected, sql]) =>
  Effect.gen(function* () {
    const steps = yield* parse(...sql);
    expect(yield* Effect.flip(validateDeployment(steps))).toMatchObject({
      reason: expect.stringMatching(expected),
    });
  }),
);

// Only adoption finds these. The name of a column must not count as the engine.
const stored = (engine: string) =>
  `CREATE MATERIALIZED VIEW counts (id UInt64, engine UInt64) ENGINE = ${engine} ORDER BY id AS SELECT id, sum(ver) AS engine FROM events GROUP BY id;`;
it.effect("names a view whose hidden table is replicated", () =>
  Effect.gen(function* () {
    const expected = {
      reason: expect.stringMatching(
        /^counts is a materialized view that keeps its own rows in a table with the engine ReplicatedSummingMergeTree, .* with TO /,
      ),
    };
    for (const engine of [
      "ReplicatedSummingMergeTree",
      "ReplicatedSummingMergeTree('/custom', 'r')",
    ]) {
      const steps = yield* parse(table("MergeTree"), stored(engine));
      for (const validate of [validateReplay, validateDeployment])
        expect(yield* Effect.flip(validate(steps))).toMatchObject(expected);
      const live = [
        {
          name: "counts",
          engine: storedView,
          sql: stored(engine),
          columns: [],
        },
      ];
      expect(yield* Effect.flip(refuseReplicatedLive(live))).toMatchObject(
        expected,
      );
    }
    const plain = yield* parse(table("MergeTree"), stored("SummingMergeTree"));
    yield* validateReplay(plain);
    yield* validateDeployment(plain);
  }),
);

it.effect("deploys what changes only the definition", () =>
  Effect.gen(function* () {
    const steps = yield* parse(
      table("ReplicatedMergeTree"),
      table("MergeTree", "plain"),
      "ALTER TABLE events ADD COLUMN note String;",
      "ALTER TABLE plain ADD COLUMN note String;",
      "RENAME TABLE events TO kept;",
      "ALTER TABLE kept DROP COLUMN note;",
      "CREATE VIEW v AS SELECT id FROM kept;",
      "DROP TABLE plain;",
    );
    yield* validateDeployment(steps);
    const { tables, plain, alters, ever } = yield* replicatedState(steps);
    expect([...tables]).toEqual([["kept", "ReplicatedMergeTree"]]);
    expect([...plain]).toEqual([]);
    expect(
      steps.flatMap((s) => (alters.has(s.path) ? [s.target] : [])),
    ).toEqual(["events", "kept"]);
    expect(ever).toBe(true);
    expect(yield* Effect.flip(refuseReplicatedSteps(steps))).toMatchObject({
      reason: expect.stringMatching(
        /^This command does not support replicated tables yet, and events uses ReplicatedMergeTree\./,
      ),
    });
  }),
);

it.effect("deploys what rewrites the parts of a table", () =>
  Effect.gen(function* () {
    const steps = yield* parse(
      table("ReplicatedMergeTree"),
      "ALTER TABLE events MODIFY COLUMN sign Int16;",
      "ALTER TABLE events ADD PROJECTION p (SELECT id ORDER BY ver);",
      "ALTER TABLE events MATERIALIZE PROJECTION p;",
      "ALTER TABLE events CLEAR PROJECTION p;",
    );
    const { rewrites } = yield* validateDeployment(steps);
    expect([...rewrites]).toEqual([steps[1]!.path]);
  }),
);

it.effect.each([
  ["INSERT INTO events VALUES (1, 1, 1);", /^Clickbox cannot insert rows/],
] as const)(
  "does not deploy what writes stored rows yet: %s",
  ([sql, expected]) =>
    Effect.gen(function* () {
      const steps = yield* parse(
        table("ReplicatedMergeTree"),
        ...sql.split("; ").map((s) => s.replace(/;?$/, ";")),
      );
      yield* validateReplay(steps);
      expect(yield* Effect.flip(validateDeployment(steps))).toMatchObject({
        reason: expect.stringMatching(expected),
      });
    }),
);
