import { Database, DatabaseError, type DatabaseShape } from "@clickbox/core";
import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  ActiveCluster,
  onCluster,
  proofOf,
  readHistory,
  refusal,
} from "./cluster.ts";
import { parseChanges } from "./generate.ts";
import { JournalReplicas, MigrationJournal, SharedJournal } from "./journal.ts";
import type { MigrationSteps } from "./source.ts";
import { validateDeployment } from "./validate.ts";

// The table had version 4 before the statement.
const mine = "mine:v4";
const root = "/clickhouse/tables/1";
const log = "/db/log";
type State = {
  // What Keeper has for the table and its two replicas.
  readonly version: number;
  // With the version of its ALTER, such as 0000000001@5, and then its command.
  readonly mutations?: readonly string[];
  // What the log of the table says about each ALTER that it still has.
  readonly alters?: Readonly<Record<string, "0" | "1">>;
  readonly replicas: readonly { version: number; pointer?: string }[];
  readonly entry?: Record<string, string>;
  // Nodes of the entry, and mutations, that a row policy hides.
  readonly hidden?: number;
  // Replicas that a row policy hides.
  readonly unseen?: number;
  readonly position?: number;
  readonly server?: string;
};
// Answers with the next state each time somebody reads the table or the position.
const keeper = (states: readonly State[]) => {
  let reads = 0;
  const now = () => states[Math.min(reads, states.length - 1)]!;
  const node = (
    path: string,
    name: string,
    value = "",
    version = "0",
    children = "0",
  ) => ({ path, name, value, version, children });
  const rows = (sql: string, bindings: Record<string, string | null> = {}) => {
    if (sql.includes("formatQuerySingleLine")) return [{ sql: bindings.sql }];
    if (sql.includes("AS log")) return [{ log }];
    if (sql.includes("max_log_ptr")) {
      const { position = 1, server = "one" } = now();
      reads++;
      return [{ server, position: String(position) }];
    }
    if (sql.includes("have_mutation"))
      return Object.entries(now().alters ?? {}).map(([altered, mutates]) => ({
        altered,
        mutates,
      }));
    if (sql.includes("AS root")) return [{ root, members: 2 }];
    const state = now();
    const all = [
      node(root, "metadata", "", String(state.version)),
      node(
        root,
        "mutations",
        "",
        "0",
        String((state.mutations ?? []).length + (state.hidden ?? 0)),
      ),
      ...(state.mutations ?? []).map((m) => {
        const [name, version = "-1", command = "x"] = m.split("@");
        return node(
          root + "/mutations",
          name!,
          `commands: ${command}\nalter version: ${version}\n`,
        );
      }),
      node(
        root,
        "replicas",
        "",
        "0",
        String(state.replicas.length + (state.unseen ?? 0)),
      ),
      ...state.replicas.flatMap(({ version, pointer = "" }, i) => [
        node(root + "/replicas", "replica" + (i + 1)),
        node(
          root + "/replicas/replica" + (i + 1),
          "metadata_version",
          String(version),
        ),
        node(root + "/replicas/replica" + (i + 1), "mutation_pointer", pointer),
      ]),
      ...Object.entries(state.entry ?? {}).map(([name, value]) =>
        name === "value"
          ? node(
              log,
              "query-1",
              value,
              "0",
              String(
                Object.keys(state.entry!).length - 1 + (state.hidden ?? 0),
              ),
            )
          : node(log + "/query-1", name, value),
      ),
    ];
    const paths = [...sql.matchAll(/'([^']*)'/g)].map((m) => m[1]);
    const found = all.filter((n) => paths.includes(n.path));
    if (paths.some((p) => p!.startsWith(root + "/replicas/"))) reads++;
    return found;
  };
  const db = {
    rows: (sql: string, bindings?: Record<string, string | null>) =>
      Effect.sync(() => rows(sql, bindings)),
    withSettings: () => db,
  } as unknown as DatabaseShape;
  return Layer.succeed(Database)(db);
};
const alter = "ALTER TABLE events (ADD COLUMN note String)";
const cluster = Effect.gen(function* () {
  const steps = yield* parseChanges([
    "CREATE TABLE events (id UInt64) ENGINE = ReplicatedMergeTree ORDER BY id;",
    "ALTER TABLE events ADD COLUMN note String;",
  ]);
  const active = yield* onCluster({ steps, external: [] }, "id", ActiveCluster);
  // As the server writes it, because nothing here formats SQL.
  return { active: active!, step: { ...steps[1]!, sql: alter } };
}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const two = (a: number, b: number) => [{ version: a }, { version: b }];
it.live.each<readonly [string, readonly State[], RegExp | undefined]>([
  ["both have it", [{ version: 5, replicas: two(5, 5) }], undefined],
  [
    "both agree on the old version",
    [{ version: 5, replicas: two(4, 4) }],
    /replica1 still has an older definition of events, and replica2 still/,
  ],
  [
    "one is behind",
    [{ version: 5, replicas: two(5, 4) }],
    /Replica replica2 still has an older definition/,
  ],
  [
    // Our change made version 5. The other one of 6 must not hide that.
    "somebody else changed the table too",
    [{ version: 6, replicas: two(6, 4) }],
    /replica2 still has an older definition/,
  ],
  [
    "one still changes its parts",
    [
      {
        version: 5,
        mutations: ["0000000001", "0000000002"],
        replicas: [
          { version: 5, pointer: "0000000002" },
          { version: 5, pointer: "0000000001" },
        ],
      },
    ],
    /replica2 is still changing the stored parts/,
  ],
  [
    "one has no copy of the table",
    [{ version: 5, replicas: [{ version: 5 }] }],
    /not every replica has events/,
  ],
])("a change is done when every replica has it: %s", ([, states, reason]) =>
  Effect.gen(function* () {
    const { active, step } = yield* cluster;
    const found = yield* active.arrived(step, Date.now());
    if (reason)
      expect(found).toEqual({
        is: "open",
        reason: expect.stringMatching(reason),
      });
    else expect(found).toEqual({ is: "done" });
  }).pipe(Effect.provide(keeper(states))),
);

const at = (...pointers: string[]) =>
  pointers.map((pointer) => ({ version: 5, pointer }));
const drop = "ALTER TABLE events DROP COLUMN old;";
it.live.each<
  readonly [string, string, readonly State[], RegExp | undefined, string?]
>([
  [
    "both reached it, and one is behind a later one",
    drop,
    [
      {
        version: 5,
        mutations: ["0000000001@5", "0000000002"],
        replicas: at("0000000002", "0000000001"),
      },
    ],
    undefined,
  ],
  [
    "one has not reached it",
    drop,
    [
      {
        version: 5,
        mutations: ["0000000001@5"],
        replicas: at("0000000001", ""),
      },
    ],
    /replica2 is still changing the stored parts/,
  ],
  [
    "it is gone, and both reached a later one",
    drop,
    [
      {
        version: 5,
        alters: { 5: "1" },
        mutations: ["0000000002"],
        replicas: at("0000000002", "0000000002"),
      },
    ],
    /Keeper no longer has the mutation.*KILL MUTATION.*#a-stopped-change/,
  ],
  [
    "it is gone, and a later one has a version that starts with the same digit",
    drop,
    [
      {
        version: 10,
        alters: {
          1: "1",
          ...Object.fromEntries([2, 3, 4, 5, 6, 7, 8, 9].map((v) => [v, "0"])),
          10: "1",
        },
        mutations: ["0000000002@10"],
        replicas: [
          { version: 10, pointer: "0000000002" },
          { version: 10, pointer: "0000000002" },
        ],
      },
    ],
    /Keeper no longer has the mutation/,
    "mine:v0",
  ],
  [
    "it is gone, and one is behind",
    drop,
    [{ version: 5, alters: { 5: "1" }, replicas: at("0000000001", "") }],
    /Keeper no longer has the mutation.*Look at replica2 first/,
  ],
  [
    "somebody kills it after the last look at the replicas",
    drop,
    [
      {
        version: 5,
        mutations: ["0000000001@5"],
        replicas: at("0000000001", "0000000001"),
      },
      { version: 5, replicas: at("0000000001", "0000000001") },
    ],
    /Keeper no longer has the mutation/,
  ],
  [
    "the log says that there was none",
    drop,
    [{ version: 5, alters: { 5: "0" }, replicas: at("", "") }],
    undefined,
  ],
  [
    "nothing shows whether there was one",
    drop,
    [{ version: 5, replicas: at("", "") }],
    /Keeper no longer has the mutation/,
  ],
  [
    "nothing shows it, for a change that never has one",
    "ALTER TABLE events ADD COLUMN note String;",
    [{ version: 5, replicas: at("", "") }],
    undefined,
  ],
  [
    "somebody else changed the table in between, and theirs is gone",
    drop,
    [
      {
        version: 6,
        alters: { 5: "1", 6: "1" },
        mutations: ["0000000001@5"],
        replicas: [
          { version: 6, pointer: "0000000001" },
          { version: 6, pointer: "0000000001" },
        ],
      },
    ],
    /Keeper no longer has the mutation/,
  ],
  [
    "the attempt does not have the version",
    drop,
    [{ version: 5, alters: { 5: "0" }, replicas: at("", "") }],
    /older version of Clickbox started this attempt/,
    "mine",
  ],
])("follows its own mutation: %s", ([, sql, states, reason, attempt = mine]) =>
  Effect.gen(function* () {
    const steps = yield* parseChanges([
      "CREATE TABLE events (id UInt64, old String) ENGINE = ReplicatedMergeTree ORDER BY id;",
      sql,
    ]);
    const active = yield* onCluster(
      { steps, external: [] },
      "id",
      ActiveCluster,
    );
    const found = yield* active!.arrived(steps[1]!, Date.now(), attempt);
    if (!reason) return expect(found).toEqual({ is: "done" });
    if (found.is !== "open") return expect(found.is).toBe("open");
    expect(found.reason + (found.next ?? "")).toMatch(reason);
  }).pipe(Effect.scoped, Effect.provide([keeper(states), NodeServices.layer])),
);

const server = (reason: string, message = "Refused.") =>
  new DatabaseError({
    operation: "command",
    reason,
    cause: Object.assign(new Error(message), { code: "15", type: reason }),
  });
const none = { version: 1, replicas: two(1, 1) };
const value = (sql = alter) =>
  `version: 5\\nquery: ${sql}\\ninitiator: a\\ninitial_query_id: ${mine}\\n`.replaceAll(
    "\\n",
    "\n",
  );
const clear = "ALTER TABLE events CLEAR PROJECTION p;";
const again = (...all: string[]) => all.map((m) => m + "@(CLEAR PROJECTION p)");
const cleared = (state: string, ...nodes: string[]) => ({
  value: value(state).replace("mine:v4", "mine:m2"),
  ...Object.fromEntries(nodes.map((name) => [name, ""])),
});
const ran = "ALTER TABLE events (CLEAR PROJECTION p)";
it.live.each<
  readonly [string, State, "done" | "missing" | "refused" | RegExp, string?]
>([
  [
    "both reached it",
    {
      version: 5,
      mutations: again("0000000003@5"),
      replicas: at("0000000003", "0000000003"),
    },
    "done",
  ],
  [
    "one has not",
    {
      version: 5,
      mutations: again("0000000003@5"),
      replicas: at("0000000003", ""),
    },
    /replica2 is still changing the stored parts/,
  ],
  [
    "one has reached the first of two",
    {
      version: 5,
      mutations: again("0000000003@5", "0000000004@6"),
      replicas: at("0000000004", "0000000003"),
    },
    /replica2 is still changing the stored parts/,
  ],
  [
    "ClickHouse can write it in another way",
    {
      version: 5,
      mutations: ["0000000003@5@(CLEAR PROJECTION IF EXISTS `p`)"],
      replicas: at("0000000003", "0000000003"),
    },
    "done",
  ],
  [
    "it has a line separator that is not \\n",
    {
      version: 5,
      mutations: ["0000000003@5@(CLEAR PROJECTION p /*\u2028*/)"],
      replicas: at("0000000003", "0000000003"),
    },
    "done",
  ],
  ...(
    [
      ["it is an older one", "0000000002@5@(CLEAR PROJECTION p)"],
      ["another projection", "0000000003@5@(CLEAR PROJECTION q)"],
      [
        "one partition only",
        "0000000003@5@(CLEAR PROJECTION p IN PARTITION 1)",
      ],
      ["the other command", "0000000003@-1@(MATERIALIZE PROJECTION p)"],
      [
        "one that also does something else",
        "0000000003@5@(CLEAR PROJECTION p), (DROP COLUMN a)",
      ],
      ["one that nobody can read", "0000000003@5@("],
    ] as const
  ).map(
    ([name, mutation]) =>
      [
        name,
        {
          version: 5,
          mutations: [mutation],
          replicas: at("0000000003", "0000000003"),
        },
        "missing",
      ] as const,
  ),
  [
    "the log says that it ran, and it is gone",
    {
      version: 5,
      entry: cleared(ran, "active", "synced", "committed"),
      replicas: at("0000000003", ""),
    },
    /Keeper has no mutation of it any more/,
  ],
  [
    "a server can still run it, and somebody ran it by hand",
    {
      version: 5,
      entry: cleared(ran, "active", "synced", "try"),
      mutations: again("0000000003@5"),
      replicas: at("0000000003", "0000000003"),
    },
    /can still run it/,
  ],
  [
    "ClickHouse refused it",
    {
      version: 5,
      entry: cleared(ran, "active", "synced"),
      replicas: at("", ""),
    },
    "refused",
  ],
  [
    "ClickHouse refused it, and somebody ran it by hand",
    {
      version: 5,
      entry: cleared(ran, "active", "synced"),
      mutations: again("0000000003@5"),
      replicas: at("0000000003", "0000000003"),
    },
    "done",
  ],
  [
    "the attempt has no number",
    {
      version: 5,
      mutations: again("0000000003@5"),
      replicas: at("0000000003", "0000000003"),
    },
    /did not record/,
    "mine",
  ],
])(
  "any later mutation with the same command proves it: %s",
  ([, state, wanted, attempt = "mine:m2"]) =>
    Effect.gen(function* () {
      const steps = yield* parseChanges([
        "CREATE TABLE events (id UInt64, PROJECTION p (SELECT id ORDER BY id)) ENGINE = ReplicatedMergeTree ORDER BY id;",
        clear,
      ]);
      const active = yield* onCluster(
        { steps, external: [] },
        "id",
        ActiveCluster,
      );
      // As the server writes it.
      const step = { ...steps[1]!, sql: ran };
      const found = yield* active!.follow(step, attempt, false, 0);
      if (typeof wanted === "string") expect(found).toEqual({ is: wanted });
      else {
        if (found.is !== "open") return expect(found.is).toBe("open");
        expect(found.reason).toMatch(wanted);
      }
    }).pipe(
      Effect.scoped,
      Effect.provide([keeper([state]), NodeServices.layer]),
    ),
);

it.live("notices another mutation with the same command during the check", () =>
  Effect.gen(function* () {
    const steps = yield* parseChanges([
      "CREATE TABLE events (id UInt64, PROJECTION p (SELECT id ORDER BY id)) ENGINE = ReplicatedMergeTree ORDER BY id;",
      clear,
    ]);
    const active = yield* onCluster(
      { steps, external: [] },
      "id",
      ActiveCluster,
    );
    const found = yield* active!.follow(
      { ...steps[1]!, sql: ran },
      "mine:m2",
      false,
      0,
    );
    expect(found).toMatchObject({
      is: "open",
      reason: expect.stringMatching(
        /Replica replica1 is still changing .*, and replica2 is still changing/,
      ),
    });
  }).pipe(
    Effect.scoped,
    Effect.provide([
      keeper([
        {
          version: 5,
          mutations: again("0000000003@5"),
          replicas: at("0000000003", "0000000003"),
        },
        {
          version: 5,
          mutations: again("0000000003@5", "0000000004@6"),
          replicas: at("0000000003", "0000000003"),
        },
      ]),
      NodeServices.layer,
    ]),
  ),
);

it.live.each<readonly [string, State, "done" | RegExp]>([
  [
    "the old version",
    { version: 4, replicas: at("", "") },
    /replica1 still has an older definition/,
  ],
  [
    "the new version",
    {
      version: 5,
      mutations: ["0000000001@5"],
      replicas: at("0000000001", "0000000001"),
    },
    "done",
  ],
])("a rewrite needs a new version of the table: %s", ([, state, wanted]) =>
  Effect.gen(function* () {
    const steps = yield* parseChanges([
      "CREATE TABLE events (id UInt64, n UInt8) ENGINE = ReplicatedMergeTree ORDER BY id;",
      "ALTER TABLE events MODIFY COLUMN n UInt16;",
    ]);
    const step = steps[1]!;
    const views = Object.assign(new Map(), { rewrites: new Set([step.path]) });
    const active = yield* onCluster(
      { steps, external: [], views },
      "id",
      ActiveCluster,
    );
    const found = yield* active!.follow(step, "mine:v4", true, 0);
    if (wanted === "done") expect(found).toEqual({ is: "done" });
    else
      expect(found).toMatchObject({
        is: "open",
        reason: expect.stringMatching(wanted),
      });
  }).pipe(Effect.scoped, Effect.provide([keeper([state]), NodeServices.layer])),
);

it("counts a type change as a rewrite unless something shows that it is not", () => {
  const step = { kind: "modifyColumn", path: "a.sql" } as const;
  expect(proofOf(step)).toBe("mutation");
  expect(proofOf(step, new Set(["a.sql"]))).toBe("mutation");
  expect(proofOf(step, new Set())).toBe("table");
});

// With an entry that shows success, this is tested on two servers.
const gone: State = {
  version: 5,
  alters: { 5: "1" },
  replicas: at("0000000001", ""),
};
const logged = (...nodes: string[]) => ({
  value: value("ALTER TABLE events (DROP COLUMN old)"),
  ...Object.fromEntries(nodes.map((name) => [name, ""])),
});
it.live.each<readonly [string, State, RegExp | undefined, string?, string?]>([
  ["the entry is gone", gone, undefined],
  ["the nodes of the entry are gone", { ...gone, entry: logged() }, undefined],
  [
    "a server can still run it",
    { ...gone, entry: logged("active", "synced", "try") },
    /can still run this statement/,
  ],
  [
    "it never ran",
    { ...gone, entry: logged("active", "synced") },
    /did not run this statement/,
  ],
  [
    "no replica has finished it",
    { ...gone, entry: logged("active", "synced", "committed") },
    /does not show that every replica ran the statement/,
  ],
  [
    "a replica has the old definition",
    { ...gone, replicas: two(5, 4) },
    /replica2 still has an older definition/,
  ],
  [
    "another mutation is unfinished",
    {
      ...gone,
      mutations: ["0000000002"],
      replicas: at("0000000002", "0000000001"),
    },
    /replica2 is still changing the stored parts/,
  ],
  [
    "its mutation is still there",
    {
      ...gone,
      mutations: ["0000000001@5"],
      replicas: at("0000000001", "0000000001"),
    },
    /still shows what happened to its mutation/,
  ],
  [
    "the table never got a new version",
    { ...gone, version: 4, replicas: two(4, 4) },
    /still shows what happened to its mutation/,
  ],
  ["the attempt has no version", gone, /did not record which version/, "mine"],
  [
    "the change has no mutation",
    gone,
    /only for a change of a replicated table/,
    mine,
    "ALTER TABLE events ADD COLUMN note String;",
  ],
  [
    "it can run again by hand",
    gone,
    /can run twice, and then Clickbox can prove them/,
    "mine:m2",
    "ALTER TABLE events CLEAR PROJECTION old;",
  ],
  [
    "it is not a change of a table",
    gone,
    /only for a change of a replicated table/,
    mine,
    "DROP TABLE events;",
  ],
])(
  "--repaired checks everything else: %s",
  ([, state, reason, attempt = mine, sql = drop]) =>
    Effect.gen(function* () {
      const steps = yield* parseChanges([
        "CREATE TABLE events (id UInt64, old String) ENGINE = ReplicatedMergeTree ORDER BY id;",
        sql,
      ]);
      const active = yield* onCluster(
        { steps, external: [] },
        "id",
        ActiveCluster,
      );
      const step = { ...steps[1]! };
      if (sql === drop) step.sql = "ALTER TABLE events (DROP COLUMN old)";
      const run = active!.repaired(step, attempt);
      if (reason) expect((yield* Effect.flip(run)).message).toMatch(reason);
      else yield* run;
    }).pipe(
      Effect.scoped,
      Effect.provide([keeper([state]), NodeServices.layer]),
    ),
);

it.live.each<readonly [string, DatabaseError, State, State, string]>([
  ["the server refused it", server("DUPLICATE_COLUMN"), none, none, "refused"],
  [
    "something was committed",
    server("DUPLICATE_COLUMN"),
    none,
    { ...none, position: 2 },
    "missing",
  ],
  [
    "another server answered",
    server("DUPLICATE_COLUMN"),
    none,
    { ...none, server: "two" },
    "missing",
  ],
  [
    "the connection broke",
    new DatabaseError({ operation: "command", cause: new Error("reset") }),
    none,
    none,
    "missing",
  ],
  ["it took too long", server("TIMEOUT_EXCEEDED"), none, none, "missing"],
  ["Keeper failed", server("KEEPER_EXCEPTION"), none, none, "missing"],
  [
    "another replica failed",
    server(
      "DUPLICATE_COLUMN",
      "There was an error on [replica2:9000]: Code 15",
    ),
    none,
    none,
    "missing",
  ],
  [
    "its entry was never committed",
    server("DUPLICATE_COLUMN"),
    { ...none, entry: { value: value(), active: "", synced: "" } },
    { ...none, entry: { value: value(), active: "", synced: "" } },
    "refused",
  ],
  [
    "a row policy hides what became of it",
    server("DUPLICATE_COLUMN"),
    none,
    { ...none, hidden: 1, entry: { value: value(), active: "", synced: "" } },
    "unclear",
  ],
  [
    // ClickHouse removes the nodes of an old entry first, also `committed`.
    "its entry is being removed",
    server("DUPLICATE_COLUMN"),
    // Nothing else was committed, so only this keeps it from being a refusal.
    none,
    { ...none, entry: { value: value() } },
    "unclear",
  ],
])(
  "a refusal is certain only if nothing can have run: %s",
  ([, error, before, after, is]) =>
    Effect.gen(function* () {
      const { active, step } = yield* cluster;
      const position = yield* active.position;
      const found = yield* active.outcome(step, mine, error, position);
      expect(found.is).toBe(is);
    }).pipe(Effect.provide(keeper([before, after]))),
);

it.live.each<readonly [string, string, boolean, State, string]>([
  ["nothing was committed", "ACCESS_DENIED", false, none, "refused"],
  [
    "somebody else committed something",
    "ACCESS_DENIED",
    false,
    { ...none, position: 2 },
    "missing",
  ],
  ["Keeper does not answer", "KEEPER_EXCEPTION", false, none, "unclear"],
  ["the account has the grant", "ACCESS_DENIED", true, none, "unclear"],
])(
  "without the log, only an unchanged position proves a refusal: %s",
  ([, reason, granted, after, is]) =>
    Effect.gen(function* () {
      const { active, step } = yield* cluster;
      const db = yield* Database;
      const position = yield* active.position;
      const found = yield* active
        .outcome(step, mine, server("UNKNOWN_IDENTIFIER"), position)
        .pipe(
          Effect.provideService(Database, {
            ...db,
            granted: () => Effect.succeed(granted),
            rows: (sql, ...rest) =>
              sql.includes("FROM system.zookeeper")
                ? Effect.fail(server(reason))
                : db.rows(sql, ...rest),
          }),
        );
      expect(found.is).toBe(is);
    }).pipe(Effect.provide(keeper([none, after]))),
);

it.live("looks again if it saw neither state of an entry", () =>
  Effect.gen(function* () {
    const { active, step } = yield* cluster;
    let looks = 0;
    const db = yield* Database;
    const found = yield* active.follow(step, mine, false, 0).pipe(
      Effect.provideService(Database, {
        ...db,
        // The entry changed from try to committed during the first look.
        rows: (sql, ...rest) =>
          Effect.map(db.rows(sql, ...rest), (rows) =>
            sql.includes("query-1/finished") && !looks++ ? [] : rows,
          ),
      }),
    );
    expect(looks).toBe(2);
    // Nothing has checked the replicas here, so it is not done yet.
    expect(found).toMatchObject({ is: "open" });
  }).pipe(
    Effect.provide(
      keeper([{ ...none, entry: { value: value(), committed: "a" } }]),
    ),
  ),
);

const setting = "ALTER TABLE events (MODIFY SETTING max_parts_in_total = 1)";
// Its answer was lost, for example. Only the DDL log can prove a changed setting.
it.live.each<readonly [string, string | undefined, RegExp | undefined]>([
  ["every server ran it", "0", undefined],
  ["one refused it", "115|Unknown", /replica2 failed to run it \(115/],
  ["one has not run it yet", undefined, /replica2 has not run it yet/],
])("a changed setting is done when the log says so: %s", ([, status, reason]) =>
  Effect.gen(function* () {
    const { active } = yield* cluster;
    const db = yield* Database;
    const answers: readonly (readonly [string, readonly object[]])[] = [
      [
        "FROM system.databases",
        [{ name: "clickbox", engine: "Replicated", target: 1 }],
      ],
      ["SELECT engine FROM", []],
      [
        "FROM system.clusters",
        ["replica1", "replica2"].map((replica) => ({
          shard: "1",
          replica,
          address: replica + ":9000",
          active: 1,
          lag: 0,
        })),
      ],
      ["AS n FROM system.database_replicas", [{ n: 2, root: "/db" }]],
      [
        "FROM system.table_engines",
        [{ shared: 0, local: 1, version: "26.8.1.1" }],
      ],
    ];
    const known: DatabaseShape = {
      ...db,
      rows: (query, ...rest) => {
        const found = answers.find(([part]) => query.includes(part));
        if (found) return Effect.succeed(found[1] as never);
        return Effect.map(db.rows(query, ...rest), (rows) =>
          query.includes("/finished")
            ? [
                ...rows,
                ...[
                  ["1|replica1", "0"],
                  ["1|replica2", status],
                ].flatMap(([name, value]) =>
                  value === undefined
                    ? []
                    : [
                        {
                          path: log + "/query-1/finished",
                          name,
                          value,
                          version: "0",
                          children: "0",
                        },
                      ],
                ),
              ]
            : rows,
        );
      },
    };
    const step = { path: "schema-restore", target: "events", sql: setting };
    const found = yield* Effect.andThen(
      active.check("schema-restore"),
      active.follow(step, mine, false, 0),
    ).pipe(Effect.provideService(Database, known));
    if (reason)
      expect(found).toEqual({
        is: "open",
        reason: expect.stringMatching(reason),
      });
    else expect(found).toEqual({ is: "done" });
  }).pipe(
    Effect.provide(
      keeper([
        {
          ...none,
          entry: { value: value(setting), committed: "a" },
        },
      ]),
    ),
  ),
);

it.live("does not call a change done if mutations are hidden", () =>
  Effect.gen(function* () {
    const { active, step } = yield* cluster;
    expect(yield* active.outcome(step, mine, undefined, "")).toMatchObject({
      is: "open",
      reason: expect.stringMatching(/cannot see everything that Keeper has/),
    });
  }).pipe(Effect.provide(keeper([{ ...none, hidden: 1 }]))),
);

it.live("does not take another statement for this one", () =>
  Effect.gen(function* () {
    const { active, step } = yield* cluster;
    const look = active.follow(step, mine, false, 0);
    expect(yield* Effect.flip(look)).toMatchObject({
      reason: expect.stringMatching(/another statement with the ID/),
    });
  }).pipe(
    Effect.provide(
      keeper([{ ...none, entry: { value: value("DROP TABLE events") } }]),
    ),
  ),
);

it.live("waits while a server can still run it", () =>
  Effect.gen(function* () {
    const { active, step } = yield* cluster;
    expect(yield* active.follow(step, mine, false, 0)).toMatchObject({
      is: "open",
      reason: expect.stringMatching(/can still run it/),
    });
  }).pipe(
    Effect.provide(keeper([{ ...none, entry: { value: value(), try: "a" } }])),
  ),
);

it("does not read an error without a code as an answer", () => {
  expect(refusal(server("DUPLICATE_COLUMN"))).toBe(true);
  expect(
    refusal(new DatabaseError({ operation: "command", cause: "504" })),
  ).toBe(false);
});

const uuid = " UUID '5d35e543-2b33-496e-bff5-db729f701d30'";
// A server adds the UUID, the columns of a view and the database.
it.live.each<readonly [string, string, boolean]>([
  [
    "CREATE VIEW notes AS SELECT id FROM u",
    `CREATE VIEW notes${uuid} (\`id\` UInt64) AS SELECT id FROM app.u`,
    true,
  ],
  [
    "CREATE TABLE notes (id UInt64) ENGINE = Log",
    `CREATE TABLE notes${uuid} (id UInt64) ENGINE = Log`,
    true,
  ],
  [
    "CREATE VIEW notes AS SELECT 1",
    `CREATE VIEW note${uuid} (\`1\` UInt8) AS SELECT 1`,
    false,
  ],
  [
    "CREATE VIEW notes AS SELECT 1",
    `CREATE TABLE notes${uuid} (id UInt64) ENGINE = Log`,
    false,
  ],
  ["DROP VIEW notes", "DROP VIEW notes", true],
  ["DROP VIEW notes", "DROP VIEW note", false],
])("checks the kind and the name: %s, logged as %s", ([sql, logged, same]) =>
  Effect.gen(function* () {
    const { active, step } = yield* cluster;
    const found = yield* Effect.result(
      active.follow({ ...step, sql }, mine, false, 0),
    ).pipe(
      Effect.provide(
        keeper([
          {
            ...none,
            entry: {
              value: value(logged.replaceAll("'", "\\'")),
              active: "",
              synced: "",
            },
          },
        ]),
      ),
    );
    if (same) expect(found).toMatchObject({ success: { is: "refused" } });
    else expect(found._tag).toBe("Failure");
  }).pipe(Effect.provide(keeper([none]))),
);

it.live("swaps no tables, because the DDL log proves nothing about that", () =>
  Effect.gen(function* () {
    const steps = yield* parse(
      table("events", "ReplicatedMergeTree"),
      table("plain", "MergeTree"),
      table("other", "MergeTree"),
      "EXCHANGE TABLES plain AND other;",
    );
    const active = yield* onCluster(
      { steps, external: [] },
      "id",
      ActiveCluster,
    );
    expect(yield* active!.obstacle(steps.slice(3))).toMatchObject({
      reason: expect.stringMatching(/cannot run EXCHANGE TABLES yet/),
    });
    expect(yield* active!.obstacle(steps.slice(0, 3))).toBeUndefined();
  }).pipe(Effect.provide(keeper([none]))),
);

const table = (name: string, engine: string) =>
  `CREATE TABLE ${name} (id UInt64) ENGINE = ${engine} ORDER BY id;`;
// A healthy database and journal, with replicas that a test can change.
const healthy = (replicas: string[], journal = replicas) => {
  const sent: { quorum: unknown; phase: string | undefined }[] = [];
  const using = (settings: Record<string, string>) =>
    ({
      rows: (sql: string, { database }: Record<string, string> = {}) =>
        Effect.sync((): unknown[] => {
          const members = database === "clickbox" ? journal : replicas;
          if (sql.includes("FROM system.databases"))
            return [
              { name: "app", engine: "Replicated", target: 1 },
              { name: "clickbox", engine: "Replicated", target: 0 },
            ];
          if (sql.includes("FROM system.table_engines"))
            return [{ shared: 0, local: 1, version: "26.8.1" }];
          if (sql.includes("FROM system.clusters"))
            return members.map((replica) => ({
              shard: "1",
              replica,
              address: replica + ":9000",
              active: 1,
              lag: 0,
            }));
          return sql.includes("AS n FROM system.database_replicas")
            ? [{ n: members.length, root: "/" + (database ?? "app") }]
            : [];
        }),
      withSettings: (more: Record<string, string>) =>
        using({ ...settings, ...more }),
      append: (_: string, row: Record<string, string>) =>
        Effect.sync(() => {
          sent.push({ quorum: settings.insert_quorum, phase: row.phase });
        }),
    }) as unknown as DatabaseShape;
  return { sent, db: using({}) };
};
const lagging = { ...none, version: 2, replicas: two(2, 1) };
const moved = { ...none, version: 2, replicas: two(2, 2) };
// The states of two looks: the end of the log, then the table, for each.
it.live.each<readonly [string, readonly State[], boolean, RegExp?]>([
  ["nothing changed", [none], true],
  ["a server lags at first", [none, lagging], true, /replica2 still has an/],
  [
    "a server is hidden",
    [{ ...none, unseen: 1 }],
    true,
    /events in Keeper is hidden/,
  ],
  ["the table changed", [none, none, none, moved], true, /^Somebody changed/],
  [
    // As with a setting, which leaves the numbers of the table alone.
    "the log moved",
    [none, none, { ...none, position: 2 }],
    true,
    /^Somebody changed/,
  ],
  ["Keeper is hidden", [none], false, /GRANT SELECT ON system\.zookeeper TO/],
])("holds what it read: %s", ([, states, granted, reason]) =>
  Effect.gen(function* () {
    const { active } = yield* cluster;
    const real = yield* Database;
    const { db } = healthy(["replica1", "replica2"]);
    const both = {
      ...real,
      granted: () => Effect.succeed(granted),
      rows: (...args: Parameters<DatabaseShape["rows"]>) =>
        args[0].includes("engine LIKE 'Replicated%")
          ? Effect.succeed([{ name: "events" }])
          : /FROM system\.(databases|table_engines|clusters)|AS n FROM/.test(
                args[0],
              )
            ? db.rows(...args)
            : real.rows(...args),
    };
    const result = yield* active
      .hold("path")
      .pipe(
        Effect.flatten,
        Effect.provideService(Database, both),
        Effect.result,
      );
    expect(result).toMatchObject(
      reason
        ? { failure: { path: "path", reason: expect.stringMatching(reason) } }
        : { _tag: "Success" },
    );
  }).pipe(Effect.provide(keeper(states))),
);
it.live("does not read a journal that this server has not created yet", () =>
  Effect.gen(function* () {
    let looks = 0;
    const asked: string[] = [];
    const db = {
      rows: (sql: string) =>
        Effect.sync((): unknown[] => {
          if (sql.includes("engine='Replicated' AND name NOT IN"))
            return ++looks < 3 ? [{ name: "clickbox" }] : [];
          asked.push(`${looks} ${sql.split(" ", 2).join(" ")}`);
          if (sql.startsWith("EXISTS")) return [{ result: 0 }];
          return [];
        }),
    } as unknown as DatabaseShape;
    const journal = yield* MigrationJournal;
    yield* Effect.result(journal.read).pipe(
      Effect.provideService(Database, db),
      Effect.provideService(SharedJournal, true),
    );
    // It has nothing left to run before anything asks whether the table exists.
    expect(asked[0]).toBe("3 EXISTS DATABASE");
  }).pipe(Effect.provide(MigrationJournal.clickhouse("id"))),
);
const parse = (...sql: string[]) =>
  parseChanges(sql).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.live("needs a journal that all servers of the database share", () =>
  Effect.gen(function* () {
    const steps = yield* parse(table("events", "ReplicatedMergeTree"));
    const start = (journal: string[]) =>
      onCluster(
        { steps, external: [] },
        "id",
        Effect.flatMap(ActiveCluster, (c) => c!.start(steps)),
      ).pipe(
        Effect.provideService(Database, healthy(["a", "b"], journal).db),
        Effect.result,
      );
    // This server sees only itself in a journal with a path of its own.
    expect(yield* start(["a"])).toMatchObject({
      failure: {
        reason: expect.stringMatching(/does not have replica b of app/),
      },
    });
    expect((yield* start(["a", "b", "c"]))._tag).toBe("Success");
  }),
);

it.live("writes no history once a replica was added", () =>
  Effect.gen(function* () {
    const replicas = ["a", "b"];
    const { db, sent } = healthy(replicas);
    const steps = yield* parse(table("events", "ReplicatedMergeTree"));
    const event = { path: "p", digest: "d", attempt: "x" };
    yield* onCluster(
      { steps, external: [] },
      "id",
      Effect.gen(function* () {
        expect(yield* JournalReplicas).toBeDefined();
        const journal = yield* MigrationJournal;
        yield* journal.append({ ...event, phase: "started" });
        replicas.push("c");
        // What a run finishes for an earlier one is part of this run.
        const nested = onCluster(
          { steps, external: [] },
          "id",
          journal.append({ ...event, phase: "verified" }),
        );
        expect((yield* Effect.result(nested))._tag).toBe("Failure");
        expect(
          yield* Effect.flip(journal.append({ ...event, phase: "succeeded" })),
        ).toMatchObject({
          reason: expect.stringMatching(
            /^The replicas changed during this run/,
          ),
        });
      }),
    ).pipe(
      Effect.provide(MigrationJournal.clickhouse("id")),
      Effect.provideService(Database, db),
    );
    expect(sent).toEqual([{ quorum: "2", phase: "started" }]);
  }),
);

// Each view of these tests reads one table and writes to another.
const writes = (steps: MigrationSteps) =>
  new Map(
    steps.flatMap((step) => {
      const [, to, from] =
        / TO (\w+) AS SELECT id FROM (\w+)/.exec(step.sql) ?? [];
      return to && from
        ? [
            [
              step.path,
              {
                source: from,
                sources: [from],
                stored: [],
                members: [],
                destination: to,
              },
            ] as const,
          ]
        : [];
    }),
  );
it.live.each<readonly [string, readonly string[], boolean]>([
  [
    "one that a later statement drops",
    [
      table("plain", "MergeTree"),
      "INSERT INTO plain VALUES (1);",
      "DROP TABLE plain;",
      "DROP TABLE old;",
    ],
    true,
  ],
  [
    "a view that keeps its own rows",
    [
      "CREATE MATERIALIZED VIEW mv (id UInt64) ENGINE = MergeTree ORDER BY id AS SELECT id FROM events;",
      "DROP TABLE old;",
    ],
    true,
  ],
  ["dropping one from before", ["DROP TABLE old;"], false],
  [
    "rows for one from before",
    ["INSERT INTO old VALUES (1);", "DROP TABLE old;"],
    true,
  ],
  [
    "rows that a view writes to one from before",
    [
      "CREATE MATERIALIZED VIEW v TO old AS SELECT id FROM events;",
      "INSERT INTO events VALUES (1);",
      "DROP VIEW v;",
      "DROP TABLE old;",
    ],
    true,
  ],
  [
    "a view that is gone before the rows",
    [
      "CREATE MATERIALIZED VIEW v TO old AS SELECT id FROM events;",
      "DROP VIEW v;",
      "INSERT INTO events VALUES (1);",
      "DROP TABLE old;",
    ],
    false,
  ],
])("creates and fills no plain table: %s", ([, pending, refused]) =>
  Effect.gen(function* () {
    const { db } = healthy(["a", "b"]);
    const steps = yield* parse(
      table("events", "ReplicatedMergeTree"),
      table("old", "MergeTree"),
      ...pending,
    );
    const start = onCluster(
      { steps, external: [], views: writes(steps) },
      "id",
      // The checks of the views themselves need a server.
      Effect.flatMap(ActiveCluster, (c) => c!.checkPlain(steps.slice(2))),
    ).pipe(Effect.provideService(Database, db));
    const result = yield* Effect.result(start);
    expect(result._tag).toBe(refused ? "Failure" : "Success");
    if (result._tag === "Failure")
      expect(result.failure).toMatchObject({
        reason: expect.stringMatching(
          /has no replicated engine, and app has 2/,
        ),
      });
  }),
);

type Queue = {
  // The entry of the log that the replica reads next, and what it has to fetch.
  readonly next: number;
  readonly get?: readonly string[];
  // Entries that Keeper counts, but the account cannot see.
  readonly hidden?: number;
  // Entries that came after Keeper gave the size of the queue.
  readonly later?: readonly string[];
  // It was away for too long, and has not copied the queue of another one yet.
  readonly lost?: boolean | "hidden";
  // How often it has copied one, before this look and after it began.
  readonly copied?: readonly [number, number];
};
type Look = readonly [Queue, Queue];
type End = {
  // The last entry of the log. Without one, it is empty, or all are hidden.
  readonly last?: number;
  readonly total?: number;
  // Entries that came after Keeper gave the size of the log.
  readonly later?: number;
  // The parts that prove that the server sees the insert, and how many it shows.
  readonly parts?: number;
  readonly known?: number;
  // The entry that each replica reads next.
  readonly places?: readonly number[];
};
const everywhere: Look = [{ next: 5 }, { next: 5 }];
it.live.each<
  readonly [string, readonly End[], readonly Look[], "done" | RegExp]
>([
  ["every server has them", [{ last: 4 }], [everywhere], "done"],
  [
    "one has not read the log",
    [{ last: 4 }],
    [[{ next: 5 }, { next: 4 }]],
    /^ClickHouse accepted this INSERT.* replica2 does not have all rows of events yet/,
  ],
  [
    "one still fetches",
    [{ last: 4 }],
    [[{ next: 5 }, { next: 5, get: ["queue-7"] }]],
    /replica2 does not have all rows/,
  ],
  [
    "one is done later, while others insert",
    [{ last: 4 }],
    [
      [{ next: 5 }, { next: 4, get: ["queue-6"] }],
      [{ next: 6 }, { next: 6, get: ["queue-7", "queue-8"] }],
      [{ next: 9 }, { next: 9, get: ["queue-8", "queue-9"] }],
      [{ next: 9 }, { next: 9, get: ["queue-9", "queue-10"] }],
    ],
    "done",
  ],
  [
    "the first entry of a table",
    [{ last: 0 }],
    [[{ next: 1 }, { next: 0 }]],
    /replica2 does not have all rows/,
  ],
  [
    "a part of the queue is hidden",
    [{ last: 4 }],
    [[{ next: 5 }, { next: 5, get: [], hidden: 1 }]],
    /replica2 does not have all rows/,
  ],
  [
    "a new entry comes while a part of the queue is hidden",
    [{ last: 4 }],
    [[{ next: 5 }, { next: 5, hidden: 1, later: ["queue-9"] }]],
    /replica2 does not have all rows/,
  ],
  [
    "a new entry comes",
    [{ last: 4 }],
    [[{ next: 5 }, { next: 5, later: ["queue-9"] }]],
    "done",
  ],
  // A server with a new session in Keeper can show the state before the insert.
  [
    "the server does not show the insert yet",
    [{ last: 3, known: 0 }, { last: 4 }],
    [[{ next: 5 }, { next: 4 }]],
    /replica2 does not have all rows/,
  ],
  [
    "the server never shows it",
    [{ last: 3, known: 0 }],
    [everywhere],
    /does not show it in Keeper/,
  ],
  [
    "the history does not have the row",
    [{ last: 4, parts: 0, known: 0 }],
    [everywhere],
    /does not show it in Keeper/,
  ],
  [
    "nothing was ever written",
    [{ total: 0, places: [0, 0] }],
    [[{ next: 0 }, { next: 0 }]],
    "done",
  ],
  // Another server answers the second query, with an older state of Keeper.
  [
    "the log is empty, and an old state shows no fetch",
    [{ total: 0, places: [6, 6] }],
    [everywhere],
    /does not have all rows/,
  ],
  [
    "the log is empty, and the place of one is hidden",
    [{ total: 0, places: [6] }],
    [[{ next: 6 }, { next: 6 }]],
    /does not show it in Keeper/,
  ],
  [
    "it is hidden whether one copied the queue of another replica",
    [{ last: 4 }],
    [[{ next: 5 }, { next: 5, lost: "hidden" }]],
    /replica2 does not have all rows/,
  ],
  // Its entries then have new names.
  [
    "one copied the queue of another replica between two looks",
    [{ last: 4 }],
    [
      [{ next: 5 }, { next: 5, get: ["queue-7"] }],
      [{ next: 5 }, { next: 5, get: ["queue-20"], copied: [1, 1] }],
    ],
    /replica2 does not have all rows/,
  ],
  [
    "one copied the queue of another replica during a look",
    [{ last: 4 }],
    [
      [{ next: 5 }, { next: 5, get: ["queue-7"] }],
      [{ next: 5 }, { next: 5, copied: [0, 1] }],
    ],
    /replica2 does not have all rows/,
  ],
  // ClickHouse removes entries that are only in the queues.
  [
    "the log is empty, but one still fetches",
    [{ total: 0 }],
    [[{ next: 5 }, { next: 5, get: ["queue-7"] }]],
    /replica2 does not have all rows/,
  ],
  [
    "the log is empty, but one has not read it",
    [{ total: 0 }],
    [[{ next: 5 }, { next: 3 }]],
    /replica2 does not have all rows/,
  ],
  [
    "one has not copied the queue of another replica yet",
    [{ last: 4 }],
    [[{ next: 5 }, { next: 5, lost: true }]],
    /replica2 does not have all rows/,
  ],
  [
    "the log of the table is hidden",
    [{ total: 3 }],
    [everywhere],
    /does not show it in Keeper/,
  ],
  [
    "the last entry of the log is hidden",
    [{ last: 3, total: 2 }],
    [everywhere],
    /does not show it in Keeper/,
  ],
  [
    "a new entry comes while one of the log is hidden",
    [{ last: 3, total: 2, later: 5 }],
    [everywhere],
    /does not show it in Keeper/,
  ],
])("waits until every server has the rows: %s", ([, ends, looks, wanted]) =>
  Effect.gen(function* () {
    const steps = yield* parse(
      table("events", "ReplicatedMergeTree"),
      "INSERT INTO events VALUES (1);",
    );
    let end = 0;
    let at = 0;
    const next = <T>(all: readonly T[], i: number) =>
      all[Math.min(i, all.length - 1)]!;
    const rows = (sql: string): unknown[] => {
      if (sql.includes("AS record"))
        return [
          {
            name: "events",
            engine: "ReplicatedMergeTree",
            root: "/t",
            record: "/j",
            members: 2,
          },
        ];
      if (sql.includes("AS known")) {
        const {
          last,
          total,
          parts = 1,
          known = 1,
          later,
          places = [5, 5],
        } = next(ends, end++);
        return [
          {
            parts,
            known,
            places: places.map((n, i) => [
              `/t/replicas/replica${i + 1}`,
              String(n),
            ]),
            logs: [last, later].flatMap((n, i) =>
              n === undefined
                ? []
                : [
                    [
                      "/t/log",
                      "log-" + String(n).padStart(10, "0"),
                      String(10 + i),
                    ],
                  ],
            ),
            tops: [["/t", String(total ?? 1), "10"]],
          },
        ];
      }
      if (!sql.includes("AS places"))
        return ["/t", "/j"].flatMap((root) =>
          sql.includes(`'${root}'`)
            ? [
                [root, "replicas", "2"],
                [root + "/replicas", "replica1", "0"],
                [root + "/replicas", "replica2", "0"],
              ].map(([path, name, children]) => ({
                path,
                name,
                value: "",
                version: "0",
                children,
              }))
            : [],
        );
      const look = next(looks, at++);
      const path = (i: number) => `/t/replicas/replica${i + 1}`;
      return [
        {
          places: look.flatMap(({ next, lost, copied = [0, 0] }, i) => [
            [path(i), "log_pointer", String(next), "1"],
            ...(lost === "hidden"
              ? []
              : [[path(i), "is_lost", lost ? "1" : "0", String(copied[0])]]),
          ]),
          after: look.map(({ copied = [0, 0] }, i) => [
            path(i),
            String(copied[1]),
          ]),
          // One more that is no fetch.
          tops: look.map(({ get = [], hidden = 0 }, i) => [
            path(i),
            String(get.length + hidden + 1),
            "10",
          ]),
          queue: look.flatMap(({ get = [], later = [] }, i) => [
            ...get.map((name) => [path(i) + "/queue", name, "9", 1]),
            ...later.map((name) => [path(i) + "/queue", name, "11", 1]),
            [path(i) + "/queue", "queue-0", "8", 0],
          ]),
        },
      ];
    };
    const db = {
      rows: (sql: string) => Effect.sync(() => rows(sql)),
      withSettings: () => db,
    } as unknown as DatabaseShape;
    const found = yield* onCluster(
      { steps, external: [] },
      "id",
      Effect.flatMap(ActiveCluster, (c) =>
        c!.landed(steps[1]!, "mine", Date.now() + (looks.length - 1) * 400),
      ),
    ).pipe(Effect.provideService(Database, db));
    if (wanted === "done") expect(found).toEqual({ is: "done" });
    else
      expect(found).toMatchObject({
        is: "open",
        reason: expect.stringMatching(wanted),
      });
  }),
);

// Before a batch, every server must also have the definition and the mutations.
it.live.each<
  readonly [
    string,
    {
      // The names of the mutations, and how many there are.
      readonly mutations?: readonly string[];
      readonly total?: number;
      // For each replica, its version of the table and its last mutation.
      readonly at: readonly (readonly [number, string])[];
      readonly known?: number;
    },
    "done" | RegExp,
  ]
>([
  [
    "all have both",
    {
      mutations: ["0000000001", "0000000000"],
      at: [
        [3, "0000000001"],
        [3, "0000000001"],
      ],
    },
    "done",
  ],
  [
    "there is no mutation",
    {
      at: [
        [3, ""],
        [4, ""],
      ],
    },
    "done",
  ],
  [
    "one has an older definition",
    {
      at: [
        [3, ""],
        [2, ""],
      ],
    },
    /replica2 still has an older definition of events/,
  ],
  [
    "one has not finished the last mutation",
    {
      mutations: ["0000000000", "0000000001"],
      at: [
        [3, "0000000000"],
        [3, "0000000001"],
      ],
    },
    /replica1 has not finished a mutation of events/,
  ],
  [
    "one has not finished any mutation",
    {
      mutations: ["0000000000"],
      at: [
        [3, "0000000000"],
        [3, ""],
      ],
    },
    /replica2 has not finished a mutation of events/,
  ],
  [
    "a mutation is hidden",
    {
      mutations: ["0000000000"],
      total: 2,
      at: [
        [3, "0000000000"],
        [3, "0000000000"],
      ],
    },
    /does not show the last row of the history/,
  ],
  [
    "the server shows an older state of Keeper",
    {
      known: 0,
      at: [
        [3, ""],
        [3, ""],
      ],
    },
    /does not show the last row of the history/,
  ],
])("waits for changes before a batch: %s", ([, t, wanted]) =>
  Effect.gen(function* () {
    const steps = yield* parse(table("events", "ReplicatedMergeTree"));
    const { mutations = [], total = mutations.length, at, known = 1 } = t;
    const path = (i: number) => `/t/replicas/replica${i + 1}`;
    const node = (path: string, name: string, value = "", children = "0") => ({
      path,
      name,
      value,
      version: "0",
      children,
    });
    const rows = (sql: string): unknown[] => {
      if (sql.includes("AS record"))
        return [
          {
            name: "events",
            engine: "ReplicatedMergeTree",
            root: "/t",
            record: "/j",
            members: 2,
          },
        ];
      if (sql.includes("AS versions"))
        return [
          {
            parts: 1,
            known,
            versions: known ? [["/t", "3"]] : [],
            tops: known ? [["/t", String(total), "10"]] : [],
            mutations: mutations.map((name) => ["/t/mutations", name, "9"]),
          },
        ];
      if (sql.includes("AS known"))
        return [
          {
            parts: 1,
            known: 1,
            places: at.map((_, i) => [path(i), "5"]),
            logs: [["/t/log", "log-0000000004", "9"]],
            tops: [["/t", "1", "10"]],
          },
        ];
      if (sql.includes("AS places"))
        return [
          {
            places: at.flatMap((_, i) => [
              [path(i), "log_pointer", "5", "1"],
              [path(i), "is_lost", "0", "1"],
            ]),
            after: at.map((_, i) => [path(i), "1"]),
            tops: at.map((_, i) => [path(i), "0", "10"]),
            queue: [],
          },
        ];
      if (sql.includes(`'${path(0)}'`))
        return at.flatMap(([version, pointer], i) => [
          node(path(i), "metadata_version", String(version)),
          node(path(i), "mutation_pointer", pointer),
        ]);
      return ["/t", "/j"].flatMap((root) =>
        sql.includes(`'${root}'`)
          ? [
              node(root, "replicas", "", "2"),
              ...at.map((_, i) => node(root + "/replicas", `replica${i + 1}`)),
            ]
          : [],
      );
    };
    const db = {
      rows: (sql: string) => Effect.sync(() => rows(sql)),
      withSettings: () => db,
    } as unknown as DatabaseShape;
    const found = yield* onCluster(
      { steps, external: [] },
      "id",
      Effect.flatMap(ActiveCluster, (c) =>
        c!.complete(
          ["events"],
          {
            journal: "clickbox.backfills",
            attempt: "mine",
            phase: "accepted",
            changes: true,
          },
          Date.now(),
          "",
        ),
      ),
    ).pipe(Effect.provideService(Database, db));
    if (wanted === "done") expect(found).toEqual({ is: "done" });
    else
      expect(found).toMatchObject({
        is: "open",
        reason: expect.stringMatching(wanted),
      });
  }),
);

// How a view uses the table t, next to its other table.
const select = {
  source: "SELECT id FROM t",
  joined: "SELECT s.id AS id FROM s INNER JOIN t ON s.id = t.id",
  subquery: "SELECT id FROM s WHERE id IN (SELECT id FROM t)",
  scalar: "WITH (SELECT max(id) FROM t) AS m SELECT id + m AS id FROM s",
  itself: "SELECT id FROM t WHERE id IN (SELECT max(id) FROM t)",
  named: "WITH n AS (SELECT id FROM t) SELECT id FROM n",
  member: "WITH n AS (SELECT id FROM t) SELECT id FROM n WHERE id IN n",
  through:
    "WITH a AS (SELECT id FROM t), b AS (SELECT id FROM a) SELECT id FROM b WHERE id NOT IN a",
  twice:
    "WITH n AS (SELECT id FROM t) SELECT a.id AS id FROM n AS a INNER JOIN n AS b ON a.id = b.id",
};
const once = {
  // The other table is read twice, but this one only by its inserts.
  "beside a repeated name":
    "WITH n AS (SELECT id FROM s) SELECT t.id AS id FROM t INNER JOIN n AS a ON a.id = t.id INNER JOIN n AS b ON b.id = t.id",
  "with its own alias": "SELECT t.id AS id FROM t AS t",
  "in a subquery": "SELECT id FROM (SELECT id FROM t) AS x",
};
const plainRefused = /reads the stored rows of t, which uses MergeTree/;
const outside = /reads t, which has 3 replicas, but the database has 2/;
const apart = /reads t, which has 1 replicas, but the database has 2/;
it.live.each<
  readonly [
    string,
    { query: string; refresh?: boolean; engine: string; total?: number },
    RegExp | undefined,
  ]
>([
  ["a plain source", { query: select.source, engine: "MergeTree" }, undefined],
  ...Object.entries(once).map(
    ([use, query]) =>
      ["plain " + use, { query, engine: "MergeTree" }, undefined] as const,
  ),
  ["one in WITH", { query: select.named, engine: "MergeTree" }, undefined],
  ...(
    [
      "joined",
      "subquery",
      "scalar",
      "itself",
      "member",
      "through",
      "twice",
    ] as const
  ).map(
    (use) =>
      [
        "plain and " + use,
        { query: select[use], engine: "MergeTree" },
        plainRefused,
      ] as const,
  ),
  [
    "plain with REFRESH",
    { query: select.source, refresh: true, engine: "MergeTree" },
    plainRefused,
  ],
  ...[undefined, true].flatMap((refresh) =>
    Object.entries({ source: select.source, joined: select.joined }).flatMap(
      ([use, query]) =>
        (
          [
            [2, undefined],
            [3, outside],
            [1, apart],
            [0, /cannot see how many replicas t has/],
          ] as const
        ).map(
          ([total, reason]) =>
            [
              `${use}, ${total} replicas${refresh ? ", REFRESH" : ""}`,
              { query, refresh, engine: "ReplicatedMergeTree", total },
              reason,
            ] as const,
        ),
    ),
  ),
])("lets a view read only rows that all servers have: %s", ([, t, reason]) =>
  Effect.gen(function* () {
    const steps = yield* parse(
      table("s", "ReplicatedMergeTree"),
      table("d", "ReplicatedMergeTree"),
      `CREATE MATERIALIZED VIEW v ${t.refresh ? "REFRESH EVERY 1 HOUR APPEND " : ""}TO d AS ${t.query};`,
    );
    const external = yield* parse(table("t", t.engine));
    const db = {
      rows: () =>
        Effect.succeed([
          { name: "s", engine: "ReplicatedMergeTree", total: 2, members: 2 },
          { name: "t", engine: t.engine, total: t.total ?? 0, members: 2 },
        ]),
      withSettings: () => db,
    } as unknown as DatabaseShape;
    const views = yield* validateDeployment(steps);
    const result = yield* onCluster(
      { steps, external, views },
      "id",
      Effect.flatMap(ActiveCluster, (c) => c!.checkSources(steps[2]!)),
    ).pipe(Effect.provideService(Database, db), Effect.result);
    if (reason)
      expect(result).toMatchObject({
        failure: { reason: expect.stringMatching(reason) },
      });
    else expect(result._tag).toBe("Success");
  }),
);

it.live("treats a project as replicated because of an external table", () =>
  Effect.gen(function* () {
    const steps = yield* parse("CREATE VIEW v AS SELECT id FROM t;");
    const active = (engine: string) =>
      Effect.gen(function* () {
        const external = yield* parse(table("t", engine));
        const project = { steps, external };
        return [
          !!(yield* onCluster(project, "id", ActiveCluster)),
          yield* readHistory(project, SharedJournal),
        ];
      }).pipe(Effect.provideService(Database, healthy(["a", "b"]).db));
    expect(yield* active("ReplicatedMergeTree")).toEqual([true, true]);
    expect(yield* active("MergeTree")).toEqual([false, false]);

    // Its own tables need a replicated engine too then.
    const own = yield* parse(
      table("d", "MergeTree"),
      "CREATE MATERIALIZED VIEW v TO d AS SELECT id FROM t;",
    );
    const external = yield* parse(table("t", "ReplicatedMergeTree"));
    const start = onCluster(
      { steps: own, external },
      "id",
      Effect.flatMap(ActiveCluster, (c) => c!.start(own)),
    ).pipe(Effect.provideService(Database, healthy(["a", "b"]).db));
    expect(yield* Effect.flip(start)).toMatchObject({
      reason: expect.stringMatching(
        /^d has no replicated engine, and app has 2/,
      ),
    });
  }),
);

it.live("finds an outside replica although the migration changes more", () =>
  Effect.gen(function* () {
    const view = (rest: string) =>
      `CREATE MATERIALIZED VIEW v ${rest}TO d AS SELECT id FROM t;`;
    const tables = [
      table("t", "ReplicatedMergeTree"),
      table("d", "ReplicatedMergeTree"),
    ];
    const told: string[] = [];
    const db = {
      rows: () =>
        Effect.succeed([
          { name: "t", engine: "ReplicatedMergeTree", total: 3, members: 2 },
        ]),
      withSettings: () => db,
    } as unknown as DatabaseShape;
    const advise = Effect.fnUntraced(function* (
      pending: number,
      ...sql: string[]
    ) {
      const steps = yield* parse(...tables, ...sql);
      const views = yield* validateDeployment(steps);
      told.length = 0;
      yield* onCluster(
        { steps, external: [], views },
        "id",
        Effect.flatMap(ActiveCluster, (c) =>
          c!.advise(steps, steps.slice(-pending)),
        ),
      ).pipe(
        Effect.provideService(Database, db),
        Effect.provideService(Console.Console, {
          ...globalThis.console,
          error: (text: string) => void told.push(text),
        }),
      );
      return told.join();
    });
    // The first statement keeps the table, so nothing may be sent.
    expect(
      yield* advise(2, "ALTER TABLE t ADD COLUMN extra UInt64;", view("")),
    ).toMatch(/would stop\. View v reads t, which has 3/);
    // Neither do new names, but a new table with the old name is another one.
    const renames = [
      "RENAME TABLE t TO u;",
      "RENAME TABLE u TO w;",
      table("t", "ReplicatedMergeTree"),
    ];
    const from = (name: string) => view("").replace("FROM t", "FROM " + name);
    expect(yield* advise(4, ...renames, from("w"))).toMatch(
      /would stop\. View v reads w, which has 3/,
    );
    expect(yield* advise(4, ...renames, from("t"))).toBe("");
    // The view keeps its query.
    const refreshing = view("REFRESH EVERY 1 YEAR APPEND ");
    expect(
      yield* advise(
        1,
        refreshing,
        "ALTER TABLE v MODIFY REFRESH EVERY 2 YEAR APPEND;",
      ),
    ).toMatch(/^Clickbox: View v reads t, which has 3/);
    // It may have missed rows already, whatever happens to it now.
    for (const change of ["DROP VIEW v;", "DROP VIEW v; " + view("")])
      expect(
        yield* advise(change.split(";").length - 1, refreshing, change),
      ).toMatch(/^Clickbox: View v reads t, which has 3/);
  }),
);
