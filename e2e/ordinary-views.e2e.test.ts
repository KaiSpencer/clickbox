import { join } from "node:path";
import { Effect, FileSystem } from "effect";
import { expect } from "@effect/vitest";
import { clickboxJson, run } from "./fixtures.ts";

import { proxy, type Rule } from "./proxy.ts";
import {
  connect,
  createUsers,
  emptyProject,
  fixture,
  role,
  serverTests,
} from "./server.ts";

const REPLACE = /^CREATE OR REPLACE VIEW/;
const create = "CREATE VIEW v AS SELECT id FROM events WHERE id > 1";
const replace =
  "CREATE OR REPLACE VIEW v AS SELECT id FROM events WHERE id > 2";
const memory = {
  status: 500,
  body: "Code: 241. DB::Exception: Memory limit (total) exceeded. (MEMORY_LIMIT_EXCEEDED)",
};

const withViews = Effect.fnUntraced(function* <E, R>(
  base: Effect.Effect<
    Effect.Success<typeof fixture | typeof emptyProject>,
    E,
    R
  >,
) {
  const p = yield* base;
  const at =
    (url: string) =>
    (args: string[], failure?: RegExp): Effect.Effect<any> =>
      clickboxJson([...args, p.migrations], url, failure, p.cwd) as any;
  const apply = (url = p.url, failure?: RegExp) =>
    Effect.gen(function* () {
      const { confirmation } = yield* at(p.url)(["migrate", "plan"]);
      return yield* at(url)(
        [
          "migrate",
          "apply",
          ...(confirmation ? ["--confirm", confirmation] : []),
        ],
        failure,
      );
    });
  return {
    ...p,
    at,
    apply,
    ids: (source: string) =>
      Effect.map(p.rows(`SELECT id FROM ${source} ORDER BY id`), (rows) =>
        (rows as { id: number }[]).map((r) => r.id),
      ),
    phases: (path: string) =>
      Effect.map(
        p.rows(
          `SELECT phase FROM ${p.journal} WHERE database_name = currentDatabase() AND path = '${path}' ORDER BY phase`,
        ),
        (rows) => (rows as { phase: string }[]).map((r) => r.phase),
      ),
    clean: Effect.gen(function* () {
      expect(yield* at(p.url)(["migrate", "status"])).toMatchObject({
        pending: 0,
      });
      expect(yield* at(p.url)(["schema", "diff"])).toMatchObject({
        changes: [],
      });
    }),
  };
});
// events holds the rows 1 to 3.
const project = Effect.gen(function* () {
  const p = yield* withViews(fixture);
  yield* p.command("INSERT INTO events VALUES (1), (2), (3)");
  return p;
});

serverTests("ordinary views", (it) => {
  // DESCRIBE prints such a type over several lines.
  it.effect("returns tuples with named fields", () =>
    Effect.gen(function* () {
      const { exec, file, command, addMigration } = yield* emptyProject;
      const type =
        "Tuple(a UInt8, b Tuple(c Array(Tuple(d UInt8, e String)), `x y` LowCardinality(String)))";
      const table = `CREATE TABLE s (id UInt8, t ${type}) ENGINE = MergeTree ORDER BY id`;
      const view = (rest = "") => `CREATE VIEW v AS SELECT id, t${rest} FROM s`;
      const outer = "CREATE VIEW w AS SELECT t FROM v";
      const save = (...statements: string[]) =>
        file("schema/all.sql", statements.join(";\n"));
      yield* save(table, view(), outer);
      yield* exec(["migrate", "generate", "initial"]);
      // The target has none of these, so stand-ins give it the types.
      expect(JSON.stringify(yield* exec(["migrate", "plan"]))).not.toMatch(
        /cannot tell|outdated/,
      );
      yield* exec(["migrate", "apply"]);
      expect(yield* exec(["schema", "diff"])).toEqual({ changes: [] });
      yield* save(table, view(", 1 AS n"), outer);
      yield* exec(["migrate", "generate", "next"]);
      const { confirmation } = yield* exec(["migrate", "plan"]);
      yield* exec(["migrate", "apply", "--confirm", confirmation]);
      expect(yield* exec(["schema", "diff"])).toEqual({ changes: [] });
      yield* command(view(", 2 AS n").replace("CREATE", "CREATE OR REPLACE"));
      const accept = ["schema", "accept"];
      yield* exec([...accept, "--confirm", (yield* exec(accept)).confirmation]);
      expect(yield* exec(["schema", "diff"])).toEqual({ changes: [] });
      // Another type is still found.
      yield* addMigration(
        "wrong",
        `CREATE VIEW x (t ${type.replace("d UInt8", "d UInt16")}) AS SELECT t FROM s`,
      );
      yield* exec(["migrate", "plan"], /has t as Tuple/);
    }),
  );
  it.effect("creates, replaces and drops views, and finds drift", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const query =
        "CREATE VIEW v AS WITH [2, 3] AS list SELECT * FROM events WHERE id IN list UNION ALL SELECT id FROM latest FINAL";
      yield* p.addMigration(
        "views",
        [
          "CREATE TABLE names (id UInt32, name String, n UInt8) ENGINE=MergeTree ORDER BY id",
          "CREATE TABLE latest (id UInt32) ENGINE=ReplacingMergeTree ORDER BY id",
          "INSERT INTO latest VALUES (2), (2)",
          "INSERT INTO names VALUES (2, 'b', 7)",
          "CREATE VIEW IF NOT EXISTS joined COMMENT 'names' AS SELECT e.id, n.name, n.n + 1 AS next FROM events AS e LEFT JOIN names AS n ON e.id = n.id WHERE e.id IN (SELECT id FROM names) SETTINGS join_use_nulls = 1",
          query,
          "CREATE OR REPLACE VIEW w AS SELECT x.id AS a, y.* EXCEPT (i) REPLACE (n + 1 AS n) FROM (SELECT id FROM v) AS x INNER JOIN (SELECT id AS i, n FROM names) AS y ON x.id = y.i",
          "CREATE VIEW declared (id UInt32) AS SELECT id FROM v WHERE (id > 0)",
        ].join(";\n"),
      );
      // Nothing is replaced yet, so this needs no approval.
      expect((yield* p.exec(["migrate", "plan"])).confirmation).toBeUndefined();
      yield* p.exec(["migrate", "apply"]);
      yield* p.clean;
      expect(yield* p.rows("SELECT name, next FROM joined")).toEqual([
        { name: "b", next: 8 },
      ]);
      expect(yield* p.ids("v")).toEqual([2, 2, 3]);

      // A wider column needs every view that returns it.
      const widen = "ALTER TABLE names MODIFY COLUMN n UInt32";
      const dir = yield* p.addMigration("widen", widen);
      yield* p.exec(
        ["migrate", "plan"],
        /View joined has next as .*CREATE OR REPLACE VIEW in this migration/,
      );
      yield* p.fs.remove(`${p.migrations}/${dir}`, { recursive: true });
      yield* p.addMigration(
        "widen",
        [
          widen,
          "CREATE OR REPLACE VIEW joined AS SELECT e.id, n.n FROM events AS e INNER JOIN names AS n ON e.id = n.id",
          "DROP VIEW w",
        ].join(";\n"),
      );
      const plan = yield* p.exec(["migrate", "plan"]);
      expect(plan.confirmation).toBeTruthy();
      const statements = plan.statements.slice(-2).map((s: any) => s.warning);
      expect(statements).toEqual([
        "Queries that read the view get the new result.",
        "Queries that read the view fail until it exists again.",
      ]);
      yield* p.exec(["migrate", "apply"], /current approval/);
      yield* p.apply();
      yield* p.command("INSERT INTO names VALUES (3, 'c', 100000)");
      expect(yield* p.rows("SELECT n FROM joined WHERE id = 3")).toEqual([
        { n: 100000 },
      ]);
      yield* p.clean;

      // Restore drops the view and creates the recorded one.
      const drifted = Effect.fnUntraced(function* (
        change: string,
        ...sql: string[]
      ) {
        yield* p.exec(
          ["schema", "diff"],
          RegExp(`"name":"v","change":"${change}"`),
        );
        const plan = yield* p.exec(["schema", "restore"]);
        expect(plan.sql).toEqual([
          "DROP VIEW declared;",
          ...sql,
          expect.stringMatching(/^\s*CREATE VIEW v AS WITH/),
          expect.stringMatching(/^\s*CREATE VIEW declared /),
        ]);
        yield* p.exec(["schema", "restore", "--confirm", plan.confirmation]);
        yield* p.clean;
      });
      yield* p.command("CREATE OR REPLACE VIEW v AS SELECT id FROM events");
      yield* drifted("changed", "DROP VIEW v;");
      // Clickbox does not support this view, but can still replace it.
      yield* p.command("DROP VIEW v");
      yield* p.command("CREATE VIEW v AS SELECT number FROM numbers(3)");
      yield* drifted("changed", "DROP VIEW v;");
      yield* p.command("DROP VIEW v");
      yield* drifted("missing");
      // The advice for a view would delete this table.
      yield* p.command("DROP VIEW v");
      yield* p.command(
        "CREATE TABLE v (id UInt32) ENGINE=MergeTree ORDER BY id",
      );
      for (const action of ["accept", "restore"])
        yield* p.exec(
          ["schema", action],
          /v: Your migrations define a view with this name, but the target has a MergeTree.* Do not run CREATE OR REPLACE VIEW/,
        );
      yield* p.command("DROP TABLE v");
      yield* p.command(query);
      yield* p.clean;
      // Other drift can still be restored.
      yield* p.command("ALTER TABLE names ADD COLUMN extra UInt8");
      expect((yield* p.exec(["schema", "restore"])).sql).toEqual([
        "ALTER TABLE names DROP COLUMN extra;",
      ]);
    }),
  );

  it.effect("generates changes to views and applies them", () =>
    Effect.gen(function* () {
      const p = yield* withViews(emptyProject);
      yield* p.ddl(", n UInt8");
      yield* p.exec(["migrate", "generate", "initial"]);
      const query = "CREATE VIEW v AS SELECT id FROM events";
      yield* p.addMigration("view", query);
      yield* p.exec(["migrate", "check"], /Desired schema differs/);
      yield* p.file("schema/a_view.sql", query + ";");
      yield* p.exec(["migrate", "check"]);
      // Queries can read the view, from the history or the desired schema.
      yield* p.fs.makeDirectory(join(p.dir, "queries"));
      const check = Effect.fnUntraced(function* (
        read: string,
        failure?: RegExp,
      ) {
        yield* p.file("queries/read.sql", read);
        for (const source of ["history", "desired"])
          yield* run(
            [
              "node",
              "../packages/cli/dist/index.js",
              "check",
              "-p",
              p.dir,
              "--source",
              source,
              "--json",
            ],
            undefined,
            failure,
          );
      });
      yield* check("SELECT id + 1 AS next FROM v WHERE id = {id:UInt32}");
      yield* check("SELECT n FROM v", /UNKNOWN_IDENTIFIER/);
      yield* p.apply();
      // The view does not return the column, so it stays as it is.
      yield* p.ddl(", n UInt32");
      const generate = Effect.fnUntraced(function* (...flags: string[]) {
        const { sql } = yield* p.exec([
          "migrate",
          "generate",
          "change",
          ...flags,
        ]);
        yield* p.exec(["migrate", "check"]);
        return sql;
      });
      expect(yield* generate("--allow-rewrite")).toEqual([
        "ALTER TABLE events MODIFY COLUMN n UInt32;",
      ]);
      yield* p.apply();
      yield* p.file("schema/a_view.sql", query.replace("id", "*") + ";");
      yield* p.file("schema/b.sql", "CREATE VIEW b AS SELECT * FROM v;");
      expect((yield* p.exec(["schema", "push"])).sql).toEqual([
        "DROP VIEW v;",
        "CREATE VIEW v AS SELECT * FROM events;",
        "CREATE VIEW b AS SELECT * FROM v;",
      ]);
      const chain = [
        "CREATE OR REPLACE VIEW v AS SELECT * FROM events;",
        "CREATE VIEW b AS SELECT * FROM v;",
      ];
      expect(yield* generate()).toEqual(chain);
      yield* p.apply();

      // The migration stops between the two views, and continues later.
      yield* p.ddl(", n UInt64");
      expect(yield* generate("--allow-rewrite")).toEqual([
        "ALTER TABLE events MODIFY COLUMN n UInt64;",
        chain[0],
        "CREATE OR REPLACE VIEW b AS SELECT * FROM v;",
      ]);
      const faulty = yield* proxy(p.url, {
        rules: [
          { match: /^\s*CREATE OR REPLACE VIEW b/, fault: memory, once: true },
        ],
      });
      yield* p.apply(faulty.url, /rejected this statement .* changed nothing/);
      const left = yield* p.exec(["migrate", "plan"]);
      expect(left.statements.map((s: any) => s.target)).toEqual(["b"]);
      yield* p.apply();
      yield* p.command("INSERT INTO events VALUES (1, 5000000000)");
      expect(yield* p.rows("SELECT toString(n) AS n FROM b")).toEqual([
        { n: "5000000000" },
      ]);
      yield* p.clean;

      yield* p.fs.remove(p.dir + "/schema/b.sql");
      yield* p.exec(
        ["migrate", "generate", "remove"],
        /b: Refusing automatic view deletion/,
      );
      expect(yield* generate("--drop-view", "b")).toEqual(["DROP VIEW b;"]);
      yield* p.apply();
      yield* p.clean;
    }),
  );

  // An equal definition leaves only the UUID to prove the replacement.
  it.effect.each([
    ["another query", replace, [3]],
    ["the same query", create.replace("CREATE", "CREATE OR REPLACE"), [2, 3]],
  ] as const)("resolves a lost answer with %s", ([, sql, expected]) =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.addMigration("view", create);
      yield* p.apply();
      const path = (yield* p.addMigration("replace", sql)) + "/migration.sql";
      const faulty = yield* proxy(p.url, {
        rules: [{ match: REPLACE, fault: "loseResponse", once: true }],
      });
      yield* p.apply(faulty.url, /Unknown outcome/);
      yield* p.at(faulty.url)(["migrate", "apply"], /Unknown outcome/);
      const attempt = faulty.sent(REPLACE)[0]!.queryId!;
      expect(
        yield* p.at(faulty.url)(["migrate", "resolve", attempt]),
      ).toMatchObject({ path });
      expect(faulty.sent(REPLACE)).toHaveLength(1);
      expect(yield* p.phases(path)).toEqual(["started", "unknown", "verified"]);
      expect(yield* p.ids("v")).toEqual(expected);
      yield* p.clean;
    }),
  );

  it.effect("needs a new UUID, not only the intended definition", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.addMigration("view", create);
      yield* p.apply();
      const same = create.replace("CREATE", "CREATE OR REPLACE");
      const path = (yield* p.addMigration("replace", same)) + "/migration.sql";
      const faulty = yield* proxy(p.url, {
        rules: [{ match: REPLACE, fault: "close" }],
      });
      yield* p.apply(faulty.url, /Unknown outcome/);
      const attempt = faulty.requests.find((r) =>
        REPLACE.test(r.sql),
      )!.queryId!;
      // As if the view was detached while Clickbox read its UUID.
      const uuid = /^SELECT toString\(uuid\) AS uuid FROM system\.tables/;
      const blind = yield* proxy(p.url, {
        rules: [{ match: uuid, fault: { status: 200, body: "" }, once: true }],
      });
      yield* p.at(blind.url)(
        ["migrate", "resolve", attempt],
        /Cannot prove the intended change/,
      );
      expect(blind.requests.some((r) => uuid.test(r.sql))).toBe(true);
      expect(yield* p.phases(path)).toEqual(["started", "unknown"]);
    }),
  );

  it.effect("stays blocked when a replacement may still arrive", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.addMigration("view", create);
      yield* p.apply();
      const path =
        (yield* p.addMigration("replace", replace)) + "/migration.sql";
      const faulty = yield* proxy(p.url, {
        rules: [{ match: REPLACE, fault: "close" }],
      });
      yield* p.apply(faulty.url, /Unknown outcome/);
      const attempt = faulty.requests.find((r) =>
        REPLACE.test(r.sql),
      )!.queryId!;
      yield* p.exec(
        ["migrate", "resolve", attempt],
        /still the view from before this statement, and Clickbox cannot prove that ClickHouse refused it.* Do not run the statement yourself until/,
      );
      yield* p.exec(["migrate", "apply"], /Unknown outcome/);
      expect(yield* p.phases(path)).toEqual(["started", "unknown"]);
      // Another view does not prove it, and the intended one does. The proxy is
      // closed, so the first request cannot arrive any more.
      yield* p.command("CREATE OR REPLACE VIEW v AS SELECT id FROM events");
      yield* p.exec(
        ["migrate", "resolve", attempt],
        /Cannot prove the intended change/,
      );
      yield* p.command(replace);
      yield* p.exec(["migrate", "resolve", attempt]);
      yield* p.clean;
    }),
  );

  it.effect("clears a replacement that ClickHouse refused", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.addMigration("view", create);
      yield* p.apply();
      const path =
        (yield* p.addMigration("replace", replace)) + "/migration.sql";
      const faulty = yield* proxy(p.url, {
        rules: [{ match: REPLACE, fault: memory, once: true }],
      });
      yield* p.apply(faulty.url, /rejected this statement .* changed nothing/);
      expect(yield* p.phases(path)).toEqual(["failed", "started"]);
      expect(yield* p.ids("v")).toEqual([2, 3]);
      yield* p.apply(faulty.url);
      expect(yield* p.ids("v")).toEqual([3]);
      yield* p.clean;
    }),
  );

  // ClickHouse replaces a table with a view without a word. Someone creates it
  // after the plan was approved and after apply checked the target.
  const table = [
    "CREATE TABLE v (id UInt32) ENGINE=MergeTree ORDER BY id",
    "INSERT INTO v VALUES (42)",
  ];
  it.effect.each([
    ["a table in place of the view", create, ["DROP VIEW v", ...table]],
    ["a table under a new name", undefined, table],
    [
      "another view",
      create,
      ["CREATE OR REPLACE VIEW v AS SELECT toUInt32(42) AS id"],
    ],
  ] as const)("keeps %s", ([, first, changes]) =>
    Effect.gen(function* () {
      const p = yield* project;
      if (first) {
        yield* p.addMigration("view", first);
        yield* p.apply();
      }
      const path =
        (yield* p.addMigration("replace", replace)) + "/migration.sql";
      const arrived = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const hold: Rule = {
        match: /"phase":"started"/,
        once: true,
        fault: {
          holdRequest: () => {
            arrived.resolve();
            return gate.promise;
          },
        },
      };
      const slow = yield* proxy(p.url, { rules: [hold] });
      yield* Effect.all(
        [
          p.apply(
            slow.url,
            /CREATE OR REPLACE VIEW would delete it.* This statement was not sent/,
          ),
          Effect.gen(function* () {
            yield* Effect.promise(() => arrived.promise);
            for (const sql of changes) yield* p.command(sql);
            gate.resolve();
          }),
        ],
        { concurrency: 2 },
      );
      expect(slow.sent(REPLACE)).toHaveLength(0);
      expect(yield* p.ids("v")).toEqual([42]);
      expect(yield* p.phases(path)).toEqual(["failed", "started"]);
      // The next plan finds it too.
      yield* p.exec(
        ["migrate", "plan"],
        first ? /Managed schema drift/ : /Existing unmanaged object v/,
      );
    }),
  );

  // Runs the changes after apply recorded that the drop started, and before it
  // sends the drop.
  const dropRace = Effect.fnUntraced(function* (
    url: string,
    apply: (url: string, failure: RegExp) => Effect.Effect<any, unknown>,
    changes: Effect.Effect<unknown, unknown>,
  ) {
    const arrived = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const slow = yield* proxy(url, {
      rules: [
        {
          match: /"phase":"started"/,
          once: true,
          fault: {
            holdRequest: () => {
              arrived.resolve();
              return gate.promise;
            },
          },
        },
      ],
    });
    yield* Effect.all(
      [
        apply(
          slow.url,
          /v is not the view that was planned.* This statement was not sent/,
        ),
        Effect.gen(function* () {
          yield* Effect.promise(() => arrived.promise);
          yield* changes;
          gate.resolve();
        }),
      ],
      { concurrency: 2 },
    );
    expect(slow.sent(/^DROP VIEW/)).toHaveLength(0);
  });
  const stored = (name: string) =>
    `CREATE MATERIALIZED VIEW ${name} ENGINE=MergeTree ORDER BY x POPULATE AS SELECT 42 AS x`;

  const sink =
    "CREATE TABLE sink (id UInt32) ENGINE=MergeTree ORDER BY id;\nCREATE MATERIALIZED VIEW v TO sink AS SELECT id FROM events";
  it.effect.each([
    ["ordinary", create],
    ["materialized", sink],
  ] as const)("drops only the %s view that was planned", ([, view]) =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.addMigration("view", view);
      yield* p.apply();
      const path =
        (yield* p.addMigration("drop", "DROP VIEW v")) + "/migration.sql";
      yield* dropRace(
        p.url,
        p.apply,
        Effect.gen(function* () {
          yield* p.command("DROP VIEW v");
          yield* p.command(stored("v"));
        }),
      );
      expect(yield* p.rows("SELECT x FROM v")).toEqual([{ x: 42 }]);
      expect(yield* p.phases(path)).toEqual(["failed", "started"]);
    }),
  );

  // An account that cannot see v in system.tables.
  const blind = Effect.fnUntraced(function* (
    p: Effect.Success<typeof project>,
  ) {
    const user = yield* role(p.url, [
      `SELECT, INSERT, CREATE, DROP, SHOW ON ${p.database}.*`,
      "SELECT, INSERT, CREATE TABLE ON " + p.journal,
      "CREATE DATABASE ON clickbox.*",
      "SELECT ON system.*",
    ]);
    const policy = "cb_hide_" + user.name.slice(5);
    yield* Effect.acquireRelease(
      p.command(
        `CREATE ROW POLICY ${policy} ON system.tables FOR SELECT USING NOT (database = '${p.database}' AND name = 'v') TO ${user.name}`,
      ),
      () =>
        p
          .command(`DROP ROW POLICY IF EXISTS ${policy} ON system.tables`)
          .pipe(Effect.ignore),
    );
    return user.url;
  });

  it.effect.skipIf(!createUsers)("finds a table that a row policy hides", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.command(
        "CREATE TABLE v (id UInt32) ENGINE=MergeTree ORDER BY id",
      );
      yield* p.command("INSERT INTO v VALUES (42)");
      yield* p.addMigration("view", replace);
      const seen = yield* proxy(yield* blind(p));
      yield* p.at(seen.url)(
        ["migrate", "apply"],
        /CREATE OR REPLACE VIEW would delete it.* This statement was not sent/,
      );
      expect(seen.sent(REPLACE)).toHaveLength(0);
      expect(yield* p.ids("v")).toEqual([42]);
    }),
  );

  it.effect.skipIf(!createUsers)(
    "does not take a view that a row policy hides for its own",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        yield* p.command("CREATE VIEW v AS SELECT 2 AS x");
        const hidden = yield* blind(p);
        const sent = /^CREATE VIEW/;
        for (const [name, sql] of [
          ["kept", "CREATE VIEW IF NOT EXISTS v AS SELECT 1 AS x"],
          ["plain", "CREATE VIEW v AS SELECT 1 AS x"],
        ] as const) {
          const dir = yield* p.addMigration(name, sql);
          const path = dir + "/migration.sql";
          const seen = yield* proxy(hidden);
          yield* p.at(seen.url)(
            ["migrate", "apply"],
            /v exists, but no migration created it\. Review.* This statement was not sent/,
          );
          expect(seen.requests.some((r) => sent.test(r.sql))).toBe(false);
          expect(yield* p.phases(path)).toEqual(["failed", "started"]);
          yield* p.fs.remove(`${p.migrations}/${dir}`, { recursive: true });
        }
        // It appears after the check, and ClickHouse refuses the statement.
        const dir = yield* p.addMigration(
          "late",
          "CREATE VIEW v AS SELECT 1 AS x",
        );
        const late = yield* proxy(hidden, {
          rules: [
            {
              match: /^EXISTS TABLE v/,
              once: true,
              fault: { status: 200, body: '{"result":0}\n' },
            },
          ],
        });
        yield* p.at(late.url)(["migrate", "apply"], /Unknown outcome/);
        expect(yield* p.phases(dir + "/migration.sql")).toEqual([
          "started",
          "unknown",
        ]);
        const attempt = late.sent(sent)[0]!.queryId!;
        yield* p.command("SYSTEM FLUSH LOGS query_log");
        yield* p.at(hidden)(
          ["migrate", "resolve", attempt],
          /ClickHouse refused this statement, so it did not create v/,
        );
        // Not even an equal view that this account can see.
        yield* p.command("CREATE OR REPLACE VIEW v AS SELECT 1 AS x");
        yield* p.exec(
          ["migrate", "resolve", attempt],
          /ClickHouse refused this statement, so it did not create v/,
        );
        yield* p.command("DROP VIEW v");
        yield* p.exec(["migrate", "resolve", attempt]);
        expect(yield* p.phases(dir + "/migration.sql")).toEqual([
          "failed",
          "started",
          "unknown",
        ]);
        yield* p.apply();
        yield* p.clean;
      }),
  );

  it.effect("clears a refused view where absence cannot be proved", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const sql = "CREATE VIEW v AS SELECT 1 AS x";
      const path = (yield* p.addMigration("view", sql)) + "/migration.sql";
      const arrived = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const slow = yield* proxy(p.url, {
        rules: [
          {
            match: /^CREATE VIEW/,
            once: true,
            fault: {
              holdRequest: () => {
                arrived.resolve();
                return gate.promise;
              },
            },
          },
        ],
      });
      yield* Effect.all(
        [
          p.apply(slow.url, /Unknown outcome/),
          Effect.gen(function* () {
            yield* Effect.promise(() => arrived.promise);
            yield* p.command(sql);
            gate.resolve();
          }),
        ],
        { concurrency: 2 },
      );
      const attempt = slow.sent(/^CREATE VIEW/)[0]!.queryId!;
      yield* p.command("SYSTEM FLUSH LOGS query_log");
      yield* p.exec(["migrate", "resolve", attempt], /did not create v/);
      // As on ClickHouse Cloud, where nothing else could clear the attempt.
      const cloud = yield* proxy(p.url, {
        rules: [
          {
            match: /^SELECT engine FROM system\.databases/,
            fault: { status: 200, body: '{"engine":"Shared"}\n' },
          },
        ],
      });
      yield* p.at(cloud.url)(["migrate", "resolve", attempt]);
      expect(yield* p.phases(path)).toEqual(["started", "unknown", "verified"]);
    }),
  );

  // Nothing can be checked between the last look and the statement.
  it.effect.each([
    ["", false],
    [" in a legacy project", true],
  ] as const)("reports a view that IF NOT EXISTS kept%s", ([, legacy]) =>
    Effect.gen(function* () {
      const p = yield* legacy ? emptyProject : project;
      const sql = "CREATE VIEW IF NOT EXISTS v AS SELECT 1 AS x";
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const migrations = legacy ? join(dir, "migrations") : p.migrations;
      if (legacy) {
        const step = join(migrations, "20261201000000_view");
        yield* fs.makeDirectory(step, { recursive: true });
        yield* fs.writeFileString(join(step, "001_view.sql"), sql + ";\n");
      } else yield* p.addMigration("view", sql);
      const arrived = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const slow = yield* proxy(p.url, {
        rules: [
          {
            match: /^CREATE VIEW IF NOT EXISTS/,
            once: true,
            fault: {
              holdRequest: () => {
                arrived.resolve();
                return gate.promise;
              },
            },
          },
        ],
      });
      const cli = (args: string[], failure: RegExp) =>
        clickboxJson(
          [...args, migrations],
          slow.url,
          failure,
          legacy ? dir : p.cwd,
        );
      yield* Effect.all(
        [
          cli(["migrate", "apply"], /Target verification failed after apply/),
          Effect.gen(function* () {
            yield* Effect.promise(() => arrived.promise);
            yield* p.command("CREATE VIEW v AS SELECT 2 AS x");
            gate.resolve();
          }),
        ],
        { concurrency: 2 },
      );
      expect(yield* p.rows("SELECT x FROM v")).toEqual([{ x: 2 }]);
      yield* cli(["schema", "diff"], /"name":"v","change":"changed"/);
    }),
  );

  it.effect("keeps a materialized view that IF NOT EXISTS kept", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.addMigration(
        "view",
        "CREATE VIEW IF NOT EXISTS v AS SELECT 1 AS x;\nDROP VIEW v",
      );
      const { confirmation } = yield* p.exec(["migrate", "plan"]);
      const arrived = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const slow = yield* proxy(p.url, {
        rules: [
          {
            match: /^CREATE VIEW IF NOT EXISTS/,
            once: true,
            fault: {
              holdRequest: () => {
                arrived.resolve();
                return gate.promise;
              },
            },
          },
        ],
      });
      yield* Effect.all(
        [
          p.at(slow.url)(
            ["migrate", "apply", "--confirm", confirmation],
            /v is not an ordinary view after this statement.* No later statement was sent/,
          ),
          Effect.gen(function* () {
            yield* Effect.promise(() => arrived.promise);
            yield* p.command(
              "CREATE MATERIALIZED VIEW v ENGINE=MergeTree ORDER BY x POPULATE AS SELECT 2 AS x",
            );
            gate.resolve();
          }),
        ],
        { concurrency: 2 },
      );
      expect(slow.sent(/^DROP VIEW/)).toHaveLength(0);
      expect(yield* p.rows("SELECT x FROM v")).toEqual([{ x: 2 }]);
    }),
  );

  it.effect.skipIf(!createUsers)(
    "does not take a view that a row policy hides for absent",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        yield* p.command("CREATE VIEW v AS SELECT 2 AS x");
        const dir = yield* p.addMigration("drop", "DROP VIEW IF EXISTS v");
        const hidden = yield* blind(p);
        const refused = /v exists, but no migration created it/;
        yield* p.at(hidden)(["migrate", "apply"], refused);
        expect(yield* p.phases(dir + "/migration.sql")).toEqual([]);
        expect(yield* p.rows("SELECT x FROM v")).toEqual([{ x: 2 }]);
        // Resolve looks again. The acknowledgement of the attempt is lost.
        yield* p.command("RENAME TABLE v TO aside");
        const lossy = yield* proxy(hidden, {
          rules: [{ match: /"phase":"succeeded"/, fault: "close" }],
        });
        yield* p.at(lossy.url)(["migrate", "apply"], /./);
        yield* p.command("RENAME TABLE aside TO v");
        const [row] = (yield* p.rows(
          `SELECT attempt FROM ${p.journal} WHERE database_name = currentDatabase() AND path = '${dir}/migration.sql'`,
        )) as { attempt: string }[];
        yield* p.at(hidden)(["migrate", "resolve", row!.attempt], refused);
      }),
  );

  if (createUsers)
    it.effect.each([
      ["an ordinary view", create, "DROP VIEW v"],
      ["a materialized view", sink, "DROP VIEW v"],
      [
        "a table",
        "CREATE TABLE v (id UInt32) ENGINE=MergeTree ORDER BY id",
        "DROP TABLE v",
      ],
    ] as const)(
      "does not take %s that a row policy hides for dropped",
      ([, first, statement]) =>
        Effect.gen(function* () {
          const p = yield* project;
          yield* p.addMigration("first", first);
          yield* p.apply();
          const path =
            (yield* p.addMigration("drop", statement)) + "/migration.sql";
          const drop = /^DROP /;
          const faulty = yield* proxy(p.url, {
            rules: [{ match: drop, fault: "close" }],
          });
          yield* p.apply(faulty.url, /Unknown outcome/);
          const attempt = faulty.requests.find((r) =>
            drop.test(r.sql),
          )!.queryId!;
          yield* p.at(yield* blind(p))(
            ["migrate", "resolve", attempt],
            /v still exists, although system.tables does not list it/,
          );
          expect(yield* p.phases(path)).toEqual(["started", "unknown"]);
          yield* p.command(statement);
          yield* p.exec(["migrate", "resolve", attempt]);
          yield* p.clean;
        }),
    );

  // Runs the changes when a matching request arrives, before ClickHouse gets it.
  const racing = Effect.fnUntraced(function* (
    exec: (
      url: string,
      args: string[],
      failure?: RegExp,
    ) => Effect.Effect<any, unknown>,
    url: string,
    match: RegExp,
    changes: Effect.Effect<unknown, unknown>,
    flags: string[],
    failure: RegExp,
  ) {
    const { confirmation } = yield* exec(url, ["schema", "restore"]);
    const arrived = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const slow = yield* proxy(url, {
      rules: [
        {
          match,
          once: true,
          fault: {
            holdRequest: () => {
              arrived.resolve();
              return gate.promise;
            },
          },
        },
      ],
    });
    yield* Effect.all(
      [
        exec(
          slow.url,
          ["schema", "restore", ...flags, "--confirm", confirmation],
          failure,
        ),
        Effect.gen(function* () {
          yield* Effect.promise(() => arrived.promise);
          yield* changes;
          gate.resolve();
        }),
      ],
      { concurrency: 2 },
    );
    return slow;
  });
  // An external target may not allow databases without table UUIDs.
  if (!process.env.CLICKBOX_E2E_URL)
    it.effect("needs a UUID for each view that it may replace", () =>
      Effect.gen(function* () {
        const p = yield* emptyProject;
        const admin = yield* connect(p.url);
        const name = "cb_ordinary_" + crypto.randomUUID().replaceAll("-", "");
        yield* Effect.acquireRelease(
          Effect.promise(() =>
            admin.command({
              query: "CREATE DATABASE " + name + " ENGINE = Ordinary",
              clickhouse_settings: { allow_deprecated_database_ordinary: 1 },
            }),
          ),
          () =>
            Effect.promise(() =>
              admin.command({ query: "DROP DATABASE " + name }),
            ),
        );
        const target = new URL(p.url);
        target.pathname = "/" + name;
        const mixed = yield* p.addMigration(
          "views",
          "CREATE VIEW v AS SELECT 1 AS x;\nCREATE OR REPLACE VIEW v AS SELECT 2 AS x",
        );
        for (const command of ["plan", "apply"])
          yield* clickboxJson(
            ["migrate", command, p.migrations],
            target.href,
            /CREATE OR REPLACE VIEW needs a database that gives views a UUID/,
            p.cwd,
          );
        // The first statement did not run either.
        expect(
          yield* p.rows(
            `SELECT name FROM system.tables WHERE database = '${name}'`,
          ),
        ).toEqual([]);
        // What the message recommends works, also for an existing view.
        yield* p.fs.remove(`${p.migrations}/${mixed}`, { recursive: true });
        const run = (args: string[]) =>
          clickboxJson([...args, p.migrations], target.href, undefined, p.cwd);
        yield* p.addMigration("view", "CREATE VIEW v AS SELECT 1 AS x");
        yield* run(["migrate", "apply"]);
        yield* p.addMigration(
          "again",
          "DROP VIEW v;\nCREATE VIEW v AS SELECT 2 AS x",
        );
        const { confirmation } = yield* run(["migrate", "plan"]);
        yield* run(["migrate", "apply", "--confirm", confirmation]);
        expect(yield* p.rows(`SELECT x FROM ${name}.v`)).toEqual([{ x: 2 }]);
        // The same goes for a table that restore changes.
        yield* p.addMigration(
          "table",
          "CREATE TABLE t (id UInt32) ENGINE=MergeTree ORDER BY id",
        );
        yield* run(["migrate", "apply"]);
        yield* p.command(`ALTER TABLE ${name}.t ADD COLUMN extra UInt8`);
        yield* racing(
          (url, args, failure) =>
            clickboxJson([...args, p.migrations], url, failure, p.cwd),
          target.href,
          /SELECT engine, toString/,
          Effect.gen(function* () {
            yield* p.command(`RENAME TABLE ${name}.t TO ${name}.aside`);
            yield* p.command(
              `CREATE TABLE ${name}.t (id UInt32, extra UInt8) ENGINE=Memory`,
            );
            yield* p.command(`INSERT INTO ${name}.t VALUES (1, 42)`);
          }),
          ["--allow-destructive"],
          /t: It was replaced after the preview.* This statement was not sent/,
        );
        expect(yield* p.rows(`SELECT extra FROM ${name}.t`)).toEqual([
          { extra: 42 },
        ]);
        yield* p.command(`DROP TABLE ${name}.t`);
        yield* p.command(`RENAME TABLE ${name}.aside TO ${name}.t`);
        yield* p.command(`ALTER TABLE ${name}.t DROP COLUMN extra`);
        // Every object has the same zero UUID here, so the engine decides.
        yield* p.addMigration("drop", "DROP VIEW v");
        const { confirmation: drop } = yield* run(["migrate", "plan"]);
        yield* dropRace(
          target.href,
          (url, failure) =>
            clickboxJson(
              ["migrate", "apply", "--confirm", drop, p.migrations],
              url,
              failure,
              p.cwd,
            ),
          Effect.gen(function* () {
            yield* p.command(`DROP VIEW ${name}.v`);
            yield* p.command(stored(name + ".v"));
          }),
        );
        expect(yield* p.rows(`SELECT x FROM ${name}.v`)).toEqual([{ x: 42 }]);
      }),
    );

  it.effect("renames and drops a table that managed views read", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.addMigration(
        "views",
        "CREATE TABLE other (id UInt32) ENGINE=MergeTree ORDER BY id;\n" +
          create +
          ";\nCREATE VIEW w AS SELECT id FROM events",
      );
      yield* p.apply();
      for (const sql of ["RENAME TABLE events TO moved", "DROP TABLE events"]) {
        const dir = yield* p.addMigration("alone", sql);
        yield* p.exec(
          ["migrate", "plan"],
          /View \w reads this, and would fail/,
        );
        yield* p.fs.remove(`${p.migrations}/${dir}`, { recursive: true });
      }
      yield* p.addMigration(
        "rename",
        [
          "DROP VIEW v",
          "CREATE OR REPLACE VIEW w AS SELECT id FROM other",
          "RENAME TABLE events TO moved",
          "CREATE VIEW v AS SELECT id FROM moved",
        ].join(";\n"),
      );
      yield* p.apply();
      expect(yield* p.ids("v")).toEqual([1, 2, 3]);
      yield* p.addMigration("drop", "DROP VIEW v;\nDROP TABLE moved");
      yield* p.apply();
      yield* p.clean;
    }),
  );

  // Moving the change of v to the end changes what w reads by position, while
  // every definition stays the same.
  it.effect("does not rebase a change that another view would misread", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const v = (columns: string) => "CREATE VIEW v AS SELECT " + columns;
      const w =
        "CREATE VIEW w AS SELECT 0 AS a, 0 AS b UNION ALL SELECT * FROM v";
      const other = "2 AS b, 1 AS a";
      yield* p.addMigration("view", v("1 AS a, 2 AS b"));
      yield* p.apply();
      yield* p.addMigration("reader", w);
      yield* p.apply();
      const branch = "20200101000000_branch";
      yield* p.fs.makeDirectory(`${p.migrations}/${branch}`);
      yield* p.file(
        `migrations/${branch}/migration.sql`,
        v(other).replace("CREATE", "CREATE OR REPLACE"),
      );
      yield* p.file("schema/v.sql", v(other));
      yield* p.file("schema/w.sql", w);
      yield* p.exec(
        ["migrate", "rebase", branch],
        /View w reads v, which now has other columns or another order/,
      );
    }),
  );

  const star = "CREATE VIEW v AS SELECT * FROM events";
  const reader = "CREATE VIEW a AS SELECT * FROM v";
  const reconciled = Effect.fnUntraced(function* (
    p: Effect.Success<typeof project>,
    action: string,
    ...flags: string[]
  ) {
    const { confirmation } = yield* p.exec(["schema", action, ...flags]);
    return yield* p.exec([
      "schema",
      action,
      ...flags,
      "--confirm",
      confirmation,
    ]);
  });

  it.effect("restores a table under a chain of views", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.addMigration("views", star + ";\n" + reader);
      yield* p.apply();
      yield* p.command("ALTER TABLE events ADD COLUMN extra UInt8");
      expect(
        (yield* reconciled(p, "restore", "--allow-destructive")).sql,
      ).toEqual([
        "DROP VIEW v;",
        "ALTER TABLE events DROP COLUMN extra;",
        star + ";",
      ]);
      yield* p.clean;
      // The reader goes too, because v can be missing or different in between.
      yield* p.command("CREATE OR REPLACE VIEW v AS SELECT toUInt32(7) AS id");
      const { sql } = yield* reconciled(p, "restore");
      expect(sql).toEqual([
        "DROP VIEW a;",
        "DROP VIEW v;",
        expect.stringContaining("CREATE VIEW v "),
        expect.stringContaining("CREATE VIEW a "),
      ]);
      yield* p.clean;
      expect(yield* p.ids("a")).toEqual([1, 2, 3]);
    }),
  );

  it.effect("restores a view that is older than a column", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.addMigration("view", star);
      yield* p.addMigration("add", "ALTER TABLE events ADD COLUMN n UInt8");
      yield* p.apply();
      yield* p.command("DROP VIEW v");
      expect((yield* reconciled(p, "restore")).sql).toEqual([
        "CREATE VIEW v (`id` UInt32) AS SELECT * FROM events;",
      ]);
      yield* p.clean;
    }),
  );

  // An account with a setting that makes toStartOfMonth return Date32 here, and
  // Date in local replay.
  const extended = Effect.fnUntraced(function* (
    p: Effect.Success<typeof project>,
  ) {
    const user = yield* role(p.url, [
      `SELECT, INSERT, CREATE, DROP, ALTER, SHOW ON ${p.database}.*`,
      "SELECT, INSERT, CREATE TABLE ON " + p.journal,
      "CREATE DATABASE ON clickbox.*",
      "SELECT ON system.*",
    ]);
    yield* p.command(
      `ALTER USER ${user.name} SETTINGS enable_extended_results_for_datetime_functions = 1`,
    );
    return user.url;
  });

  it.effect.skipIf(!createUsers)(
    "uses the types that the target gives a view",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        const at = p.at(yield* extended(p));
        const month = "SELECT toStartOfMonth(ts) AS x FROM t";
        yield* p.addMigration(
          "older",
          `CREATE TABLE t (ts DateTime64(3)) ENGINE=MergeTree ORDER BY ts;\nCREATE VIEW older AS SELECT *, toStartOfMonth(ts) AS x FROM t;\nALTER TABLE t ADD COLUMN n UInt8`,
        );
        yield* p.apply();
        yield* p.addMigration(
          "views",
          `CREATE VIEW v AS ${month};\nCREATE VIEW w AS SELECT ts AS x FROM t`,
        );
        yield* at(["migrate", "apply"]);
        yield* p.command("INSERT INTO t (ts) VALUES ('2200-03-05 00:00:00')");
        yield* p.command("DROP VIEW v");
        const { confirmation, sql } = yield* at(["schema", "restore"]);
        expect(sql).toEqual([`CREATE VIEW v AS ${month};`]);
        yield* at(["schema", "restore", "--confirm", confirmation]);
        const read =
          "SELECT toString(x) AS x FROM v SETTINGS enable_extended_results_for_datetime_functions = 1";
        expect(yield* p.rows(read)).toEqual([{ x: "2200-03-01" }]);
        // This view needs its old columns, and only the target knows their types.
        yield* p.command("DROP VIEW older");
        // Its table changes too, so the preview cannot tell yet.
        yield* p.command("ALTER TABLE t ADD COLUMN extra UInt8");
        const both = yield* at(["schema", "restore"]);
        yield* at(
          [
            "schema",
            "restore",
            "--allow-destructive",
            "--confirm",
            both.confirmation,
          ],
          /older: It has x as Date, but on the target its query returns Date32.* This statement was not sent.* Of 2 statements, the first 1 ran/,
        );
        yield* at(
          ["schema", "restore"],
          /older: It has x as Date, but on the target its query returns Date32.* Write a migration that replaces the view/,
        );
        yield* p.command(
          "CREATE VIEW older (ts DateTime64(3), x Date) AS SELECT *, toStartOfMonth(ts) AS x FROM t",
        );
        // This one returns 2149-06-06.
        yield* p.command(`CREATE OR REPLACE VIEW w (x Date) AS ${month}`);
        yield* at(
          ["schema", "accept"],
          /w: It has x as Date, but on the target its query returns Date32/,
        );
      }),
  );

  // With the setting of the extended user, toStartOfMonth() of a DateTime64
  // returns Date32. Local replay always sees Date.
  const dates = {
    table: "CREATE TABLE t (ts DateTime64(3)) ENGINE=MergeTree ORDER BY ts",
    v: "VIEW v AS SELECT toDate(ts) AS ts FROM t",
    a: "VIEW a AS SELECT toStartOfMonth(ts) AS x FROM v",
    b: "VIEW b AS SELECT x FROM a",
    change: "CREATE OR REPLACE VIEW v AS SELECT ts FROM t",
  };
  const outdated =
    /change\/migration.sql.*: View (a|b) reads what this statement changes. It has x as Date, but on the target its query returns Date32.* Replace \1 after this statement with CREATE OR REPLACE VIEW/;

  it.effect.skipIf(!createUsers)(
    "refuses to leave a view with types that only the target can see",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        const url = yield* extended(p);
        const at = p.at(url);
        yield* p.addMigration(
          "base",
          [
            dates.table,
            ...[dates.v, dates.a, dates.b].map((view) => "CREATE " + view),
          ].join(";\n"),
        );
        yield* at(["migrate", "apply"]);
        const uuids =
          "SELECT name, uuid FROM system.tables WHERE database = currentDatabase() ORDER BY name";
        const before = yield* p.rows(uuids);
        const again = [dates.a, dates.b].map((v) => "CREATE OR REPLACE " + v);
        // Each reader has to follow, also the reader of a reader.
        for (const statements of [[], again.slice(0, 1)]) {
          const dir = yield* p.addMigration(
            "change",
            [dates.change, ...statements].join(";\n"),
          );
          yield* at(["migrate", "plan"], outdated);
          yield* at(["migrate", "apply"], outdated);
          expect(yield* p.rows(uuids)).toEqual(before);
          yield* p.fs.remove(`${p.migrations}/${dir}`, { recursive: true });
        }
        yield* p.addMigration("change", [dates.change, ...again].join(";\n"));
        yield* p.apply(url);
        yield* p.command("INSERT INTO t VALUES ('2200-03-05 00:00:00')");
        expect(
          yield* p.rows(
            "SELECT toString(x) AS x FROM b SETTINGS enable_extended_results_for_datetime_functions = 1",
          ),
        ).toEqual([{ x: "2200-03-01" }]);
        expect(yield* at(["schema", "diff"])).toEqual({ changes: [] });
      }),
  );

  it.effect.skipIf(!createUsers)(
    "judges a view that the same run creates by the target too",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        yield* p.addMigration(
          "base",
          [dates.table, "CREATE " + dates.v, "CREATE " + dates.a].join(";\n"),
        );
        yield* p.addMigration("change", dates.change);
        const url = yield* extended(p);
        const at = p.at(url);
        yield* at(["migrate", "plan"], outdated);
        yield* at(["migrate", "apply"], outdated);
        // This setting hides the outer WITH from nested queries.
        yield* p.command(
          `ALTER USER ${new URL(url).username} SETTINGS enable_extended_results_for_datetime_functions = 1, enable_global_with_statement = 0`,
        );
        yield* at(["migrate", "plan"], outdated);
        expect(yield* p.rows("EXISTS TABLE t")).toEqual([{ result: 0 }]);
        // With the default settings, the same migrations are right.
        const plan = yield* p.exec(["migrate", "plan"]);
        expect(plan.statements.at(-1).warning).not.toMatch(/target/);
        yield* p.apply();
        yield* p.clean;
      }),
  );

  it.effect.skipIf(!createUsers)(
    "follows a table that takes the name of a dropped view",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        const right = yield* p.addMigration(
          "right",
          [
            "CREATE VIEW v AS SELECT toUInt8(1) AS x",
            "DROP VIEW v",
            "CREATE TABLE v (x UInt32) ENGINE=MergeTree ORDER BY tuple()",
            "CREATE VIEW a AS SELECT x FROM v",
            "CREATE VIEW b AS SELECT x FROM a",
            "CREATE OR REPLACE VIEW a AS SELECT toUInt32(x) AS x FROM v",
          ].join(";\n"),
        );
        yield* p.exec(["migrate", "plan"]);
        yield* p.fs.remove(`${p.migrations}/${right}`, { recursive: true });
        yield* p.addMigration(
          "change",
          [
            "CREATE VIEW v AS SELECT toDateTime64('2020-01-01 00:00:00', 3) AS ts",
            "DROP VIEW v",
            "CREATE TABLE v (ts Date) ENGINE=MergeTree ORDER BY tuple()",
            "CREATE VIEW a AS SELECT ts FROM v",
            "CREATE VIEW b AS SELECT toStartOfMonth(ts) AS x FROM a",
            "CREATE OR REPLACE VIEW a AS SELECT toDateTime64(ts, 3) AS ts FROM v",
          ].join(";\n"),
        );
        yield* p.at(yield* extended(p))(["migrate", "plan"], outdated);
      }),
  );

  it.effect.skipIf(!createUsers)(
    "sees a table that takes the name of a view that is still read",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        const at = p.at(yield* extended(p));
        yield* p.addMigration(
          "base",
          [
            dates.table,
            "CREATE VIEW v AS SELECT toStartOfMonth(ts) AS x FROM t",
            "CREATE VIEW a AS SELECT * FROM v",
          ].join(";\n"),
        );
        yield* at(["migrate", "apply"]);
        const table = (name: string) =>
          `CREATE TABLE ${name} (x Date) ENGINE=MergeTree ORDER BY tuple()`;
        for (const statements of [
          ["DROP VIEW v", table("v")],
          [table("w"), "DROP VIEW v", "RENAME TABLE w TO v"],
        ]) {
          const dir = yield* p.addMigration("change", statements.join(";\n"));
          yield* at(
            ["migrate", "plan"],
            /View a reads what this statement changes. It has x as Date32, but on the target its query returns Date\./,
          );
          yield* p.fs.remove(`${p.migrations}/${dir}`, { recursive: true });
        }
      }),
  );

  it.effect("does not refuse views that are right at every point", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.addMigration(
        "columns",
        [
          "CREATE TABLE t (x UInt8, k UInt8) ENGINE=MergeTree ORDER BY tuple()",
          "CREATE TABLE u (k UInt8, n UInt8 ALIAS k) ENGINE=MergeTree ORDER BY tuple()",
          "CREATE VIEW v AS SELECT * FROM t",
          "CREATE VIEW y AS SELECT n FROM u",
          "CREATE VIEW a AS SELECT * FROM v",
          "CREATE VIEW b AS SELECT * FROM y",
          // The views above never had this column.
          "ALTER TABLE t ADD COLUMN m UInt8",
          "CREATE OR REPLACE VIEW v AS SELECT x, k FROM t",
          "CREATE OR REPLACE VIEW y AS SELECT n FROM u WHERE k > 1",
          // Both views keep UInt8, although the column gets another type.
          "ALTER TABLE t MODIFY COLUMN x UInt32",
          "CREATE OR REPLACE VIEW v AS SELECT toUInt8(x) AS x, k FROM t",
        ].join(";\n"),
      );
      const plan = yield* p.exec(["migrate", "plan"]);
      for (const { warning } of plan.statements)
        expect(warning ?? "").not.toMatch(/on the target|The target/);
      yield* p.apply();
      yield* p.clean;
    }),
  );

  // Nothing can stand in for a table that is read with FINAL.
  const final = (columns: string) =>
    [
      "CREATE TABLE r (ts DateTime64(3)) ENGINE=ReplacingMergeTree ORDER BY ts",
      `CREATE OR REPLACE VIEW v AS SELECT ${columns} FROM r FINAL`,
    ].join(";\n");
  const undecided =
    /The target cannot tell yet whether a keeps the right types/;
  for (const [name, setting, v, columns, failure] of [
    ["the default settings", false, dates.v, "ts", undefined],
    [
      "a wider type on the target",
      true,
      dates.v,
      "ts",
      /a: The migrations ran, but this view needs another one. It has x as Date, but on the target its query returns Date32/,
    ],
    [
      // Drift also finds this one, but cannot say what to do.
      "a narrower type on the target",
      true,
      "VIEW v AS SELECT ts FROM t",
      "toDate(ts) AS ts",
      /a: The migrations ran, but this view needs another one. It has x as Date32, but on the target its query returns Date\./,
    ],
  ] as const)
    it.effect.skipIf(setting && !createUsers)(
      "looks again after the last statement, with " + name,
      () =>
        Effect.gen(function* () {
          const p = yield* project;
          const url = setting ? yield* extended(p) : p.url;
          yield* p.addMigration(
            "base",
            [
              dates.table,
              "CREATE " + v,
              // Only the latest definition counts, and it declares no columns.
              "CREATE VIEW a (x Date) AS SELECT toDate(ts) AS x FROM v",
              "CREATE OR REPLACE " + dates.a,
            ].join(";\n"),
          );
          const base = yield* p.at(url)(["migrate", "plan"]);
          yield* p.at(url)([
            "migrate",
            "apply",
            "--confirm",
            base.confirmation,
          ]);
          yield* p.addMigration("change", final(columns));
          const plan = yield* p.at(url)(["migrate", "plan"]);
          expect(plan.statements.at(-1).warning).toMatch(undecided);
          yield* p.at(url)(
            ["migrate", "apply", "--confirm", plan.confirmation],
            failure,
          );
          expect((yield* p.at(url)(["migrate", "status"])).pending).toBe(0);
          if (!failure) return;
          // It stays blocked with the same advice, and following it helps.
          yield* p.at(url)(["migrate", "apply"], failure);
          yield* p.addMigration("fix", "CREATE OR REPLACE " + dates.a);
          const fix = yield* p.at(url)(["migrate", "plan"]);
          yield* p.at(url)(["migrate", "apply", "--confirm", fix.confirmation]);
          expect(yield* p.at(url)(["schema", "diff"])).toEqual({ changes: [] });
        }),
    );

  for (const [name, v, columns] of [
    ["wider", dates.v, "ts"],
    // Drift also finds these.
    ["narrower", "VIEW v AS SELECT ts FROM t", "toDate(ts) AS ts"],
  ] as const)
    it.effect.skipIf(!createUsers)(
      `names every view that a run leaves with a ${name} type`,
      () =>
        Effect.gen(function* () {
          const p = yield* project;
          const at = p.at(yield* extended(p));
          const other = dates.a.replace("VIEW a", "VIEW c");
          yield* p.addMigration(
            "base",
            [
              dates.table,
              "CREATE " + v,
              "CREATE " + dates.a,
              "CREATE " + other,
            ].join(";\n"),
          );
          yield* at(["migrate", "apply"]);
          yield* p.addMigration("change", final(columns));
          const { confirmation } = yield* at(["migrate", "plan"]);
          const both =
            /"a, c: The migrations ran, but these views need another one. a: It has x as .* c: It has x as .* Replace each one/;
          yield* at(["migrate", "apply", "--confirm", confirmation], both);
          yield* at(["migrate", "apply"], both);
          yield* p.addMigration(
            "fix",
            `CREATE OR REPLACE ${dates.a};\nCREATE OR REPLACE ${other}`,
          );
          const fix = yield* at(["migrate", "plan"]);
          yield* at(["migrate", "apply", "--confirm", fix.confirmation]);
          expect((yield* at(["migrate", "status"])).pending).toBe(0);
        }),
    );

  it.effect("warns if hidden columns and a wildcard meet", () =>
    Effect.gen(function* () {
      const t =
        "CREATE TABLE t (x UInt8, n UInt64 ALIAS x, k UInt8) ENGINE=MergeTree ORDER BY tuple()";
      for (const statements of [
        [
          t,
          "CREATE TABLE u (x UInt8, k UInt8, n UInt64 ALIAS x) ENGINE=MergeTree ORDER BY tuple()",
          "CREATE VIEW v AS SELECT * FROM t WHERE n > 0 UNION ALL SELECT * FROM u WHERE n > 0",
          "CREATE VIEW a AS SELECT k FROM v",
          "CREATE OR REPLACE VIEW v AS SELECT x, k FROM t",
        ],
        [
          // COLUMNS also returns n.
          t,
          "CREATE VIEW v AS SELECT tuple(x, k, n) AS k FROM t",
          "CREATE VIEW a AS SELECT k FROM v",
          "CREATE OR REPLACE VIEW v AS SELECT tuple(COLUMNS('.*')) AS k FROM t",
        ],
      ]) {
        const p = yield* project;
        yield* p.addMigration("hidden", statements.join(";\n"));
        const plan = yield* p.exec(["migrate", "plan"]);
        expect(plan.statements.at(-1).warning).toMatch(undecided);
        yield* p.apply();
        yield* p.clean;
      }
    }),
  );

  it.effect("warns if a value from a subquery can decide a type", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.addMigration(
        "base",
        [
          "CREATE TABLE t (k UInt32) ENGINE=MergeTree ORDER BY k",
          "CREATE VIEW v AS SELECT k FROM t WHERE k = 0",
          "CREATE VIEW a AS SELECT CAST(k, if((SELECT max(k) FROM v) > 0, 'UInt32', 'UInt8')) AS x FROM v",
        ].join(";\n"),
      );
      yield* p.apply();
      yield* p.command("INSERT INTO t VALUES (0), (100000)");
      yield* p.addMigration(
        "change",
        "CREATE OR REPLACE VIEW v AS SELECT k FROM t WHERE k > 0",
      );
      const plan = yield* p.exec(["migrate", "plan"]);
      expect(plan.statements.at(-1).warning).toMatch(undecided);
      yield* p.exec(
        ["migrate", "apply", "--confirm", plan.confirmation],
        /this view needs another one.* UInt32/,
      );
    }),
  );

  it.effect.skipIf(!createUsers)(
    "looks at the views at a backfill where the run can stop",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        const url = yield* extended(p);
        yield* p.command(
          `GRANT SELECT, INSERT, CREATE TABLE ON clickbox.* TO ${new URL(url).username}`,
        );
        const at = p.at(url);
        yield* p.addMigration(
          "base",
          [
            dates.table,
            "CREATE TABLE copies (id UInt32) ENGINE=MergeTree ORDER BY id",
            "CREATE " + dates.v,
            "CREATE " + dates.a,
          ].join(";\n"),
        );
        yield* at(["migrate", "apply"]);
        const change = yield* p.addMigration("change", dates.change);
        const later = yield* p.addMigration(
          "later",
          "CREATE OR REPLACE " + dates.a,
        );
        yield* p.fs.writeFileString(
          join(p.migrations, later, "requires.json"),
          '{"backfill":"job"}',
        );
        const job = join(p.migrations, "..", "backfills", "job");
        yield* p.fs.makeDirectory(job, { recursive: true });
        for (const [name, text] of [
          [
            "backfill.json",
            '{"source":"events","destination":"copies","from":1,"to":4,"batchSize":3}',
          ],
          [
            "backfill.sql",
            "INSERT INTO copies SELECT id FROM events WHERE id >= {from:UInt64} AND id < {to:UInt64}",
          ],
          [
            "verify.sql",
            "SELECT count() = 3 AS ok FROM copies WHERE id >= {from:UInt64} AND id < {to:UInt64}",
          ],
        ] as const)
          yield* p.fs.writeFileString(join(job, name), text);
        yield* at(
          ["migrate", "plan"],
          /change.*: View a reads what .* Date32.* Do that before \d+_later, which waits for a backfill/,
        );
        // Local replay is right for the default settings.
        const plan = yield* p.exec(["migrate", "plan"]);
        expect(plan.statements.at(-2).warning).not.toMatch(/target/i);
        // The target cannot judge this one before.
        yield* p.fs.writeFileString(
          join(p.migrations, change, "migration.sql"),
          final("ts"),
        );
        const { confirmation, statements } = yield* at(["migrate", "plan"]);
        expect(statements.at(-2).warning).toMatch(undecided);
        const stopped =
          /Waiting for verified backfill.*\\nDo not read view a until a migration replaces it. It has x as Date, .* Date32/;
        yield* at(["migrate", "apply", "--confirm", confirmation], stopped);
        const next = yield* at(["migrate", "plan"]);
        yield* at(
          ["migrate", "apply", "--confirm", next.confirmation],
          stopped,
        );
        yield* at(["backfill", "run", "job", "--ingestion-paused"]);
        const last = yield* at(["migrate", "plan"]);
        yield* at(["migrate", "apply", "--confirm", last.confirmation]);
        expect((yield* at(["migrate", "status"])).pending).toBe(0);
      }),
  );

  it.effect.each<[string, string]>(
    createUsers
      ? [
          ["has rows", "now"],
          ["gets rows in the same run", "seed"],
          ["gets rows after the plan", "late"],
          ["is the old one of another rebuild", "rebuild"],
        ]
      : [],
  )(
    "looks at the views before a run stops at a rebuild whose table %s",
    ([, rows]) =>
      Effect.gen(function* () {
        const p = yield* project;
        const context = yield* Effect.context<never>();
        const url = yield* extended(p);
        yield* p.command(
          `GRANT SELECT, INSERT, CREATE TABLE ON clickbox.* TO ${new URL(url).username}`,
        );
        yield* p.command(
          `GRANT SHOW ROW POLICIES ON ${p.database}.* TO ${new URL(url).username}`,
        );
        const at = p.at(url);
        const first = rows === "rebuild" ? "first" : "copies";
        const rebuild = (table: string, old: string) =>
          p.addMigration(
            "rebuild",
            [
              `CREATE TABLE ${table}_new (id UInt32) ENGINE=MergeTree ORDER BY tuple()`,
              `INSERT INTO ${table}_new (id) SELECT id FROM ${table}`,
              `EXCHANGE TABLES ${table} AND ${table}_new`,
              `RENAME TABLE ${table}_new TO ${old}`,
            ].join(";\n"),
          );
        yield* p.addMigration(
          "base",
          [
            dates.table,
            `CREATE TABLE ${first} (id UInt32) ENGINE=MergeTree ORDER BY id`,
            "CREATE " + dates.v,
            "CREATE " + dates.a,
          ].join(";\n"),
        );
        yield* at(["migrate", "apply"]);
        const insert = p.command("INSERT INTO copies VALUES (1)");
        if (rows === "now") yield* insert;
        // Its copy is there, and its old table gets the name.
        if (rows === "rebuild") {
          yield* p.command("INSERT INTO first VALUES (1)");
          yield* rebuild("first", "copies");
          yield* at(["migrate", "apply"], /rebuild run first/);
          yield* at(["rebuild", "run", "first", "--ingestion-paused"]);
        }
        const change = yield* p.addMigration("change", dates.change);
        if (rows === "seed")
          yield* p.addMigration("seed", "INSERT INTO copies (id) VALUES (1)");
        yield* rebuild("copies", "copies_old");
        yield* p.addMigration("later", "CREATE OR REPLACE " + dates.a);
        // An empty table needs no copy, so there may be no stop.
        yield* at(
          ["migrate", "plan"],
          rows === "late"
            ? undefined
            : /change.*: View a reads what .* Date32.* Do that before \d+_rebuild, which waits for a copy/,
        );
        // The target cannot judge this one before.
        yield* p.fs.writeFileString(
          join(p.migrations, change, "migration.sql"),
          final("ts"),
        );
        const { confirmation } = yield* at(["migrate", "plan"]);
        const net = yield* proxy(url, {
          rules: [
            {
              match: /^\s*CREATE TABLE copies_new/,
              fault: {
                holdRequest: () =>
                  Effect.runPromiseWith(context)(
                    rows === "late" ? Effect.orDie(insert) : Effect.void,
                  ),
              },
            },
          ],
        });
        yield* p.at(net.url)(
          ["migrate", "apply", "--confirm", confirmation],
          /rebuild run copies.*\\nDo not read view a until a migration replaces it. It has x as Date, .* Date32/,
        );
        yield* at(["rebuild", "run", "copies", "--ingestion-paused"]);
        const last = yield* at(["migrate", "plan"]);
        yield* at(["migrate", "apply", "--confirm", last.confirmation]);
        expect((yield* at(["migrate", "status"])).pending).toBe(0);
      }),
  );

  it.effect("does not judge a view by rows that the run changes", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.addMigration(
        "base",
        "CREATE TABLE t (k UInt32) ENGINE=MergeTree ORDER BY k",
      );
      yield* p.apply();
      yield* p.command("INSERT INTO t VALUES (123)");
      yield* p.addMigration(
        "views",
        [
          "INSERT INTO t (k) VALUES (0)",
          "CREATE VIEW a (x UInt32) AS SELECT CAST(k, if((SELECT min(k) FROM t) > 0, 'UInt64', 'UInt32')) AS x FROM t",
        ].join(";\n"),
      );
      const plan = yield* p.exec(["migrate", "plan"]);
      expect(plan.statements.at(-1).warning).toMatch(undecided);
      yield* p.exec(["migrate", "apply"]);
      // Another migration does not affect the view.
      yield* p.addMigration(
        "next",
        "CREATE TABLE u (k UInt32) ENGINE=MergeTree ORDER BY k",
      );
      const next = yield* p.exec(["migrate", "plan"]);
      expect(next.statements.at(-1).warning ?? "").not.toMatch(/target/i);
      yield* p.exec(["migrate", "apply"]);
      yield* p.clean;
    }),
  );

  it.effect.skipIf(!createUsers)("checks the types that a view declares", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const at = p.at(yield* extended(p));
      const declared = dates.a.replace("VIEW a", "VIEW a (x Date)");
      yield* p.addMigration(
        "base",
        [dates.table, "CREATE " + dates.v, "CREATE " + declared].join(";\n"),
      );
      // These are right as long as v returns a Date.
      yield* at(["migrate", "apply"]);
      yield* p.addMigration(
        "change",
        [dates.change, "CREATE OR REPLACE " + declared].join(";\n"),
      );
      yield* at(
        ["migrate", "plan"],
        /#00000002: View a declares other types than its query returns. It has x as Date, but on the target its query returns Date32.* Remove the column list/,
      );
      const plan = yield* p.exec(["migrate", "plan"]);
      expect(plan.statements.at(-1).warning).not.toMatch(/target/i);
    }),
  );

  it.effect.skipIf(!createUsers)(
    "sees a changed column type that only matters on the target",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        const at = p.at(yield* extended(p));
        yield* p.addMigration(
          "base",
          "CREATE TABLE t (x UInt8) ENGINE=MergeTree ORDER BY tuple();\nCREATE VIEW a AS SELECT toStartOfMonth(CAST(x, if(toTypeName(x) = 'UInt8', 'Date', 'DateTime64(3)'))) AS x FROM t",
        );
        yield* at(["migrate", "apply"]);
        yield* p.addMigration("change", "ALTER TABLE t MODIFY COLUMN x UInt32");
        yield* at(["migrate", "plan"], outdated);
      }),
  );

  for (const [name, v, columns, types] of [
    ["wider", dates.v, "ts", "Date, but .* returns Date32"],
    [
      "narrower",
      "VIEW v AS SELECT ts FROM t",
      "toDate(ts) AS ts",
      "Date32, but .* returns Date\\.",
    ],
  ] as const)
    it.effect.skipIf(!createUsers)(
      "still looks at the views after a run that stopped halfway, with a " +
        name +
        " type",
      () =>
        Effect.gen(function* () {
          const p = yield* project;
          const url = yield* extended(p);
          const at = p.at(url);
          yield* p.addMigration(
            "base",
            [dates.table, "CREATE " + v, "CREATE " + dates.a].join(";\n"),
          );
          yield* at(["migrate", "apply"]);
          yield* p.addMigration(
            "change",
            final(columns) + ";\nCREATE VIEW z AS SELECT ts FROM t",
          );
          const faulty = yield* proxy(url, {
            rules: [{ match: /^\s*CREATE VIEW z/, fault: memory, once: true }],
          });
          const { confirmation } = yield* at(["migrate", "plan"]);
          yield* p.at(faulty.url)(
            ["migrate", "apply", "--confirm", confirmation],
            /rejected this statement .* created nothing/,
          );
          // The rest of the migration can run, but the view is not forgotten.
          const plan = yield* at(["migrate", "plan"]);
          expect(plan.statements.at(-1).warning).toMatch(
            new RegExp("View a needs another migration. It has x as " + types),
          );
          const failure =
            /a: The migrations ran, but this view needs another one/;
          yield* at(["migrate", "apply"], failure);
          expect((yield* at(["migrate", "status"])).pending).toBe(0);
          // Nor when nothing is left to run.
          yield* at(["migrate", "apply"], failure);
          yield* p.addMigration("fix", "CREATE OR REPLACE " + dates.a);
          const fix = yield* at(["migrate", "plan"]);
          yield* at(["migrate", "apply", "--confirm", fix.confirmation]);
          yield* at(["migrate", "apply"]);
        }),
    );

  it.effect("still refuses to deploy over a view that someone changed", () =>
    Effect.gen(function* () {
      const apply = ["migrate", "apply"];
      for (const [declared, failure] of [
        [" (x UInt32)", /a: Managed schema drift/],
        ["", /a: The migrations ran, but this view needs another one/],
      ] as const) {
        const p = yield* project;
        yield* p.addMigration(
          "base",
          [
            "CREATE TABLE t (x UInt32) ENGINE=MergeTree ORDER BY x",
            "CREATE VIEW v AS SELECT x FROM t",
            `CREATE VIEW a${declared} AS SELECT x FROM v`,
            "CREATE OR REPLACE VIEW v AS SELECT x FROM t WHERE x > 0",
          ].join(";\n"),
        );
        yield* p.apply();
        yield* p.command(
          "CREATE OR REPLACE VIEW a (x UInt8) AS SELECT x FROM v",
        );
        yield* p.addMigration("next", "ALTER TABLE t ADD COLUMN n UInt8");
        yield* p.exec(apply, failure);
        expect((yield* p.exec(["migrate", "status"])).pending).toBe(1);
      }
    }),
  );

  it.effect("still sees columns in another order as drift", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const a = "VIEW a AS SELECT x, y FROM v";
      yield* p.addMigration(
        "base",
        [
          "CREATE TABLE t (x UInt32, y String) ENGINE=MergeTree ORDER BY x",
          "CREATE VIEW v AS SELECT x, y FROM t",
          "CREATE " + a,
          "CREATE OR REPLACE VIEW v AS SELECT x, y FROM t WHERE x > 0",
        ].join(";\n"),
      );
      yield* p.apply();
      yield* p.command(
        "CREATE OR REPLACE VIEW a (y String, x UInt8) AS SELECT x, y FROM v",
      );
      yield* p.addMigration("next", "CREATE OR REPLACE " + a);
      yield* p.exec(["migrate", "plan"], /a: Managed schema drift/);
    }),
  );

  it.effect.skipIf(!createUsers)(
    "only looks at changes that can give a view other types",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        yield* p.addMigration(
          "base",
          "CREATE TABLE t (ts DateTime64(3), n UInt8 DEFAULT 0) ENGINE=MergeTree ORDER BY ts;\nCREATE VIEW a AS SELECT toStartOfMonth(ts) AS x FROM t",
        );
        yield* p.apply();
        // The view had these types before, so this migration may run.
        yield* p.addMigration(
          "default",
          "ALTER TABLE t MODIFY COLUMN n UInt8 DEFAULT 1",
        );
        const at = p.at(yield* extended(p));
        const plan = yield* at(["migrate", "plan"]);
        yield* at([
          "migrate",
          "apply",
          ...(plan.confirmation ? ["--confirm", plan.confirmation] : []),
        ]);
      }),
  );

  it.effect.skipIf(!createUsers)(
    "ignores a statement that creates a table again",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        yield* p.addMigration(
          "base",
          [
            dates.table,
            "CREATE VIEW a AS SELECT toStartOfMonth(ts) AS x FROM t",
          ].join(";\n"),
        );
        yield* p.apply();
        yield* p.addMigration(
          "again",
          dates.table.replace("TABLE t", "TABLE IF NOT EXISTS t"),
        );
        // The types are outdated for this user, but not because of this.
        const plan = yield* p.at(yield* extended(p))(["migrate", "plan"]);
        expect(plan.statements.at(-1).warning ?? "").not.toMatch(/target/i);
        yield* p.apply();
        yield* p.clean;
      }),
  );

  it.effect.skipIf(!createUsers)(
    "gets the types of a nested WITH like CREATE VIEW does",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        const url = yield* extended(p);
        yield* p.command(
          `ALTER USER ${new URL(url).username} SETTINGS enable_global_with_statement = 0`,
        );
        const at = p.at(url);
        yield* p.addMigration(
          "base",
          [
            "CREATE VIEW v AS SELECT toUInt32(100000) AS k",
            "CREATE VIEW a AS WITH v AS (SELECT toUInt8(k % 10) AS k FROM v) SELECT k FROM (SELECT k FROM v) AS s",
          ].join(";\n"),
        );
        yield* at(["migrate", "apply"]);
        yield* p.addMigration(
          "change",
          "CREATE OR REPLACE VIEW v AS SELECT toUInt32(100001) AS k",
        );
        const { confirmation } = yield* at(["migrate", "plan"]);
        yield* at(["migrate", "apply", "--confirm", confirmation]);
        expect(yield* p.rows("SELECT k FROM a")).toEqual([{ k: 1 }]);
      }),
  );

  for (const setting of [
    "enable_global_with_statement = 0",
    "join_use_nulls, enable_global_with_statement = 0",
    "compatibility = '24.8'",
  ])
    it.effect.skipIf(!createUsers)(`asks about a query with ${setting}`, () =>
      Effect.gen(function* () {
        const p = yield* project;
        const at = p.at(yield* extended(p));
        const a = `VIEW a AS SELECT toStartOfMonth(ts) AS x FROM (SELECT ts FROM v) AS s SETTINGS ${setting}`;
        yield* p.addMigration(
          "base",
          [
            dates.table,
            "CREATE " + dates.v,
            "CREATE " + a,
            // This one always returns a Date.
            `CREATE VIEW b AS WITH v AS (SELECT toDate(ts) AS ts FROM v) SELECT ts AS x FROM (SELECT ts FROM v) AS s SETTINGS ${setting}`,
          ].join(";\n"),
        );
        yield* at(["migrate", "apply"]);
        yield* p.addMigration("change", dates.change);
        yield* at(["migrate", "plan"], /View a reads what .* Date32/);
        yield* p.addMigration("repair", "CREATE OR REPLACE " + a);
        const { confirmation } = yield* at(["migrate", "plan"]);
        yield* at(["migrate", "apply", "--confirm", confirmation]);
      }),
    );

  it.effect.skipIf(!createUsers)(
    "cannot ask about a query with an old compatibility before it runs",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        const at = p.at(yield* extended(p));
        const a =
          "VIEW a AS SELECT toStartOfMonth(ts) AS x FROM (SELECT ts FROM v) AS s SETTINGS compatibility = '20.1'";
        yield* p.addMigration(
          "base",
          [dates.table, "CREATE " + dates.v, "CREATE " + a].join(";\n"),
        );
        yield* at(["migrate", "apply"]);
        yield* p.addMigration("change", dates.change);
        const { statements, confirmation } = yield* at(["migrate", "plan"]);
        expect(statements.at(-1).warning).toMatch(
          /The target cannot tell yet whether a keeps the right types/,
        );
        yield* at(
          ["migrate", "apply", "--confirm", confirmation],
          /a: The migrations ran, but this view needs another one\. It has x as Date, but .* Date32/,
        );
        // The new v is there now, so the target can tell.
        yield* p.addMigration("next", dates.table.replace("t (", "u ("));
        const next = yield* at(["migrate", "plan"]);
        expect(next.statements.at(-1).warning).toMatch(
          /View a needs another migration\. It has x as Date, but .* Date32/,
        );
        yield* p.addMigration("repair", "CREATE OR REPLACE " + a);
        const repair = yield* at(["migrate", "plan"]);
        yield* at(["migrate", "apply", "--confirm", repair.confirmation]);
      }),
  );

  it.effect.skipIf(!createUsers)(
    "cannot ask about a setting in a rare spelling before it runs",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        const at = p.at(yield* extended(p));
        yield* p.addMigration(
          "base",
          [
            dates.table,
            ...[dates.v, dates.a, dates.b].map((view) => "CREATE " + view),
          ].join(";\n"),
        );
        yield* at(["migrate", "apply"]);
        // The new a returns another type, and b keeps the old one.
        const a =
          "VIEW a AS SELECT toStartOfMonth(ts) AS x FROM (SELECT ts FROM v) AS s SETTINGS enable_global_with_statement == 0";
        yield* p.addMigration(
          "change",
          [dates.change, "CREATE OR REPLACE " + a].join(";\n"),
        );
        const { statements, confirmation } = yield* at(["migrate", "plan"]);
        expect(
          statements.map((s: { warning?: string }) => s.warning).join("\n"),
        ).toMatch(/The target cannot tell yet whether b keeps the right types/);
        yield* at(
          ["migrate", "apply", "--confirm", confirmation],
          /b: The migrations ran, but this view needs another one\. It has x as Date, but .* Date32/,
        );
      }),
  );

  it.effect.skipIf(!createUsers)(
    "compares a view that has a nested WITH by the types that it gets",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        const url = yield* extended(p);
        yield* p.command(
          `ALTER USER ${new URL(url).username} SETTINGS enable_extended_results_for_datetime_functions = 1, enable_global_with_statement = 0`,
        );
        const at = p.at(url);
        const query =
          "WITH t AS (SELECT toStartOfMonth(ts) AS x FROM t) SELECT x FROM (SELECT x FROM t) AS s";
        yield* p.addMigration(
          "base",
          [
            "CREATE TABLE t (ts DateTime64(3), x UInt32) ENGINE=MergeTree ORDER BY ts",
            "CREATE VIEW a AS " + query,
            "ALTER TABLE t ADD COLUMN n UInt8",
          ].join(";\n"),
        );
        yield* at(["migrate", "apply"]);
        yield* p.command("CREATE OR REPLACE VIEW a (x UInt32) AS " + query);
        yield* p.addMigration("next", "ALTER TABLE t ADD COLUMN m UInt8");
        yield* at(["migrate", "apply"], /drift/i);
      }),
  );

  it.effect("only asks the target about queries that it replayed", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.addMigration(
        "base",
        [dates.table, "CREATE " + dates.v, "CREATE " + dates.a].join(";\n"),
      );
      yield* p.apply();
      yield* p.addMigration("change", dates.change);
      const other =
        "CREATE OR REPLACE VIEW a AS SELECT toString(ts) AS x FROM v";
      const client = yield* connect(p.url);
      const slow = yield* proxy(p.url, {
        rules: [
          {
            match: REPLACE,
            fault: { holdRequest: () => client.command({ query: other }) },
            once: true,
          },
        ],
      });
      yield* p.apply(slow.url, /Target verification failed after apply/);
      expect(slow.sent(/DESCRIBE TABLE .*toString/)).toHaveLength(0);
    }),
  );

  it.effect.skipIf(!createUsers)(
    "accepts the types of the target in a view that is older than a column",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        const at = p.at(yield* extended(p));
        yield* p.addMigration(
          "older",
          dates.table +
            ";\nCREATE VIEW older AS SELECT *, toStartOfMonth(ts) AS x FROM t;\nALTER TABLE t ADD COLUMN n UInt8",
        );
        yield* at(["migrate", "apply"]);
        expect(yield* at(["schema", "diff"])).toEqual({ changes: [] });
        yield* p.addMigration("next", "ALTER TABLE t ADD COLUMN m UInt8");
        yield* at(["migrate", "apply"]);
        // This one really has other types than its query returns.
        yield* p.command(
          "CREATE OR REPLACE VIEW older (ts DateTime64(3), x DateTime) AS SELECT *, toStartOfMonth(ts) AS x FROM t",
        );
        yield* at(["schema", "diff"], /older/);
      }),
  );

  it.effect("names the check that failed before it restores a view", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.addMigration(
        "older",
        star + ";\nALTER TABLE events ADD COLUMN n UInt8",
      );
      yield* p.apply();
      yield* p.command("DROP VIEW v");
      // The table changes too, so the preview leaves the check for later.
      yield* p.command("ALTER TABLE events ADD COLUMN extra UInt8");
      const flags = ["schema", "restore", "--allow-destructive"];
      const { confirmation } = yield* p.exec(flags);
      const faulty = yield* proxy(p.url, {
        rules: [{ match: /^DESCRIBE TABLE/, fault: "close" }],
      });
      yield* p.at(faulty.url)(
        [...flags, "--confirm", confirmation],
        /v: Cannot check which columns the query of this view returns\. .* This statement was not sent/,
      );
      expect(faulty.sent(/^\s*CREATE VIEW/)).toHaveLength(0);
    }),
  );

  it.effect.skipIf(!createUsers)(
    "accept checks the views that read a changed view",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        const url = yield* extended(p);
        const at = p.at(url);
        const month = "VIEW a AS SELECT toStartOfMonth(ts) AS x FROM v";
        yield* p.addMigration(
          "views",
          `CREATE TABLE t (ts DateTime64(3)) ENGINE=MergeTree ORDER BY ts;\nCREATE VIEW v AS SELECT toDate(ts) AS ts FROM t;\nCREATE ${month};\nCREATE VIEW b AS SELECT x FROM a;\nCREATE VIEW older AS SELECT ts FROM t`,
        );
        yield* at(["migrate", "apply"]);
        // Another target with the same history and setting.
        const other = yield* withViews(emptyProject);
        const otherUrl = yield* extended(other);
        const there = (args: string[]) =>
          clickboxJson([...args, p.migrations], otherUrl, undefined, other.cwd);
        yield* there(["migrate", "apply"]);
        const user = yield* connect(url);
        const run = (query: string) =>
          Effect.tryPromise(() => user.command({ query }));
        yield* run("CREATE OR REPLACE VIEW v AS SELECT ts FROM t");
        yield* at(
          ["schema", "accept"],
          /a: It has x as Date, but on the target its query returns Date32/,
        );
        yield* run("CREATE OR REPLACE " + month);
        yield* at(
          ["schema", "accept"],
          /b: It has x as Date, but on the target its query returns Date32/,
        );
        yield* run("CREATE OR REPLACE VIEW b AS SELECT x FROM a");
        // This one needs its columns in the migration. The others must not get
        // them, because local replay gives a and b other types than the target.
        yield* run("CREATE OR REPLACE VIEW older AS SELECT * FROM t");
        yield* run("ALTER TABLE t ADD COLUMN n UInt8");
        const { confirmation, sql } = yield* at(["schema", "accept"]);
        expect(sql).toEqual([
          "ALTER TABLE t ADD COLUMN n UInt8;",
          "CREATE OR REPLACE VIEW v AS SELECT ts FROM t;",
          "CREATE OR REPLACE " + month + ";",
          "CREATE OR REPLACE VIEW b AS SELECT x FROM a;",
          "CREATE OR REPLACE VIEW older (`ts` DateTime64(3)) AS SELECT * FROM t;",
        ]);
        const uuids =
          "SELECT name, uuid FROM system.tables WHERE database = currentDatabase() AND engine = 'View' ORDER BY name";
        const before = yield* p.rows(uuids);
        yield* at(["schema", "accept", "--confirm", confirmation]);
        expect(yield* p.rows(uuids)).toEqual(before);
        expect(yield* at(["schema", "diff"])).toEqual({ changes: [] });
        const follow = Effect.gen(function* () {
          const plan = yield* there(["migrate", "plan"]);
          yield* there(["migrate", "apply", "--confirm", plan.confirmation]);
        });
        yield* follow;
        const types =
          "SELECT table, type FROM system.columns WHERE database = currentDatabase() AND name = 'x' ORDER BY table";
        expect(yield* other.rows(types)).toEqual([
          { table: "a", type: "Date32" },
          { table: "b", type: "Date32" },
        ]);
        // The other way round, local replay sees the same type in v too.
        const back = [
          "VIEW v AS SELECT toStartOfMonth(ts) AS ts FROM t",
          "VIEW a AS SELECT ts AS x FROM v",
        ];
        const accept = Effect.gen(function* () {
          const { confirmation } = yield* at(["schema", "accept"]);
          yield* at(["schema", "accept", "--confirm", confirmation]);
          yield* follow;
        });
        const reader = "CREATE OR REPLACE VIEW b AS SELECT x FROM a";
        yield* p.addMigration(
          "back",
          [...back.map((sql) => "CREATE OR REPLACE " + sql), reader].join(
            ";\n",
          ),
        );
        for (const go of [at, there]) {
          const plan = yield* go(["migrate", "plan"]);
          yield* go(["migrate", "apply", "--confirm", plan.confirmation]);
        }
        expect(yield* other.rows(types)).toEqual([
          { table: "a", type: "Date32" },
          { table: "b", type: "Date32" },
        ]);
        yield* run(
          "CREATE OR REPLACE VIEW v AS SELECT toDate(ts) AS ts FROM t",
        );
        yield* run("CREATE OR REPLACE " + back[1]);
        yield* run(reader);
        yield* accept;
        expect(yield* other.rows(types)).toEqual([
          { table: "a", type: "Date" },
          { table: "b", type: "Date" },
        ]);
      }),
  );

  it.effect.skipIf(!createUsers)(
    "lists the columns only of the views that need it",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        const at = p.at(yield* extended(p));
        const month = "SELECT toStartOfMonth(ts) AS x FROM t";
        yield* p.addMigration(
          "views",
          `CREATE TABLE t (ts DateTime64(3)) ENGINE=MergeTree ORDER BY ts;\nCREATE VIEW older AS SELECT * FROM t;\nALTER TABLE t ADD COLUMN n UInt8;\nCREATE VIEW v AS ${month}`,
        );
        yield* at(["migrate", "apply"]);
        yield* p.command("DROP VIEW older");
        yield* p.command("DROP VIEW v");
        const { sql, confirmation } = yield* at(["schema", "restore"]);
        expect(sql).toEqual([
          "CREATE VIEW older (`ts` DateTime64(3)) AS SELECT * FROM t;",
          `CREATE VIEW v AS ${month};`,
        ]);
        yield* at(["schema", "restore", "--confirm", confirmation]);
        expect(yield* at(["schema", "diff"])).toEqual({ changes: [] });

        // push sees a declared type, although the target infers another one.
        yield* p.file(
          "schema/events.sql",
          "CREATE TABLE events (id UInt32) ENGINE=MergeTree ORDER BY id;",
        );
        yield* p.file(
          "schema/t.sql",
          "CREATE TABLE t (ts DateTime64(3), n UInt8) ENGINE=MergeTree ORDER BY ts;",
        );
        yield* p.file(
          "schema/older.sql",
          "CREATE VIEW older (ts DateTime64(3)) AS SELECT * FROM t;",
        );
        yield* p.file("schema/v.sql", `CREATE VIEW v AS ${month};`);
        expect((yield* at(["schema", "push"])).sql).toEqual([]);
        yield* p.file("schema/v.sql", `CREATE VIEW v (x Date) AS ${month};`);
        expect((yield* at(["schema", "push"])).sql).toEqual([
          "DROP VIEW v;",
          `CREATE VIEW v (\`x\` Date) AS ${month};`,
        ]);
      }),
  );

  it.effect("accepts changed views without touching them", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.addMigration("views", star + ";\n" + reader);
      yield* p.apply();
      const uuid =
        "SELECT uuid FROM system.tables WHERE database = currentDatabase() AND name = 'v'";
      yield* p.command(
        "CREATE OR REPLACE VIEW v AS SELECT id FROM events WHERE id > 1",
      );
      // The view is older than this column.
      yield* p.command("ALTER TABLE events ADD COLUMN extra UInt8");
      const before = yield* p.rows(uuid);
      const done = yield* reconciled(p, "accept");
      expect(done.sql.join("\n")).toMatch(
        /ADD COLUMN extra[^]*CREATE OR REPLACE VIEW v AS SELECT id/,
      );
      yield* p.clean;
      expect(yield* p.rows(uuid)).toEqual(before);
      yield* p.command("DROP VIEW a");
      yield* p.exec(
        ["schema", "accept"],
        /a: Refusing automatic view deletion/,
      );
      expect((yield* reconciled(p, "accept", "--drop-view", "a")).sql).toEqual([
        "DROP VIEW a;",
      ]);
      yield* p.clean;
      // Nothing may record a view that returns wrong values.
      yield* p.command(
        "CREATE OR REPLACE VIEW v AS SELECT id, extra FROM events",
      );
      yield* reconciled(p, "accept");
      yield* p.command("ALTER TABLE events MODIFY COLUMN extra UInt32");
      yield* p.exec(
        ["schema", "accept", "--allow-rewrite"],
        /View v has extra as UInt8, but its query returns UInt32/,
      );
    }),
  );

  it.effect("pushes views without replacing anything", () =>
    Effect.gen(function* () {
      const p = yield* withViews(emptyProject);
      yield* p.ddl("");
      yield* p.file("schema/v.sql", star + ";");
      yield* p.file("schema/a.sql", reader + ";");
      yield* p.exec(["migrate", "generate", "initial"]);
      yield* p.apply();
      yield* p.ddl(", n UInt8");
      expect((yield* reconciled(p, "push")).sql).toEqual([
        "DROP VIEW a;",
        "DROP VIEW v;",
        "ALTER TABLE events ADD COLUMN n UInt8;",
        star + ";",
        reader + ";",
      ]);
      expect((yield* p.exec(["schema", "push"])).sql).toEqual([]);
      expect(yield* p.rows("SELECT id, n FROM a")).toEqual([]);
    }),
  );

  it.effect("push keeps a table that took the name of a view earlier", () =>
    Effect.gen(function* () {
      const p = yield* withViews(emptyProject);
      yield* p.ddl("");
      yield* p.file("schema/v.sql", star + ";");
      yield* p.exec(["migrate", "generate", "initial"]);
      yield* p.apply();
      const live =
        "CREATE TABLE v (id UInt32, payload String) ENGINE = MergeTree ORDER BY id";
      yield* p.command("DROP VIEW v");
      yield* p.command(live);
      yield* p.command("INSERT INTO v VALUES (42, 'keep')");
      const push = ["schema", "push", "--allow-destructive"];
      const refused =
        /define a view with this name, but the target has a MergeTree/;
      for (const wanted of [live.replace(", payload String", ""), star]) {
        yield* p.file("schema/v.sql", wanted + ";");
        yield* p.exec(push, refused);
      }
      yield* p.file("schema/v.sql", live + ";");
      expect((yield* p.exec(push)).sql).toEqual([]);
      expect(yield* p.rows("SELECT id, payload FROM v")).toEqual([
        { id: 42, payload: "keep" },
      ]);
    }),
  );

  it.effect("push keeps a refreshable view that took the name of a view", () =>
    Effect.gen(function* () {
      const p = yield* withViews(emptyProject);
      const copy = (columns: string) =>
        p.file(
          "schema/copy.sql",
          `CREATE TABLE copy (${columns}) ENGINE = MergeTree ORDER BY id;`,
        );
      yield* p.ddl("");
      yield* copy("id UInt32");
      yield* p.file("schema/v.sql", star + ";");
      yield* p.exec(["migrate", "generate", "initial"]);
      yield* p.apply();
      const live =
        "CREATE MATERIALIZED VIEW v REFRESH EVERY 1 YEAR TO copy EMPTY AS SELECT id FROM events";
      yield* p.command("DROP VIEW v");
      yield* p.command(live);
      yield* p.file("schema/v.sql", live + ";");
      expect((yield* p.exec(["schema", "push"])).sql).toEqual([]);
      // The new column would replace the view, although its definition is right.
      yield* copy("id UInt32, n UInt8");
      yield* p.exec(
        ["schema", "push", "--allow-destructive"],
        /define a view with this name, but the target has a MaterializedView/,
      );
    }),
  );

  const grant = /CHECK GRANT SHOW TABLES ON v/;
  it.effect.each([
    [
      "a table that took the name of a changed view",
      "CREATE OR REPLACE VIEW v AS SELECT toUInt32(7) AS id",
      ["DROP VIEW v", ...table],
      /v is not the view that was planned.* This statement was not sent/,
    ],
    [
      "another view",
      "CREATE OR REPLACE VIEW v AS SELECT toUInt32(7) AS id",
      ["CREATE OR REPLACE VIEW v AS SELECT toUInt32(42) AS id"],
      /v is not the view that was planned.* This statement was not sent/,
    ],
    [
      "a table that took the name of a missing view",
      "DROP VIEW v",
      table,
      /v exists, but no migration created it.* This statement was not sent/,
    ],
  ] as const)("restore keeps %s", ([, drift, race, failure]) =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.addMigration("view", create);
      yield* p.apply();
      yield* p.command(drift);
      const slow = yield* racing(
        (url, args, failure) => p.at(url)(args, failure),
        p.url,
        grant,
        Effect.forEach(race, (sql) => p.command(sql)),
        [],
        failure,
      );
      expect(slow.sent(/^\s*(DROP|CREATE( OR REPLACE)?) VIEW/)).toHaveLength(0);
      expect(yield* p.ids("v")).toEqual([42]);
    }),
  );

  it.effect("checks the name before it creates a materialized view", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.addMigration("view", sink);
      yield* p.apply();
      yield* p.command("DROP VIEW v");
      const slow = yield* racing(
        (url, args, failure) => p.at(url)(args, failure),
        p.url,
        grant,
        Effect.forEach(table, (sql) => p.command(sql)),
        [],
        /v exists, but no migration created it.* This statement was not sent/,
      );
      expect(slow.sent(/^\s*CREATE MATERIALIZED VIEW/)).toHaveLength(0);
      expect(yield* p.ids("v")).toEqual([42]);
    }),
  );

  it.effect("restore checks the table right before it changes it", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.addMigration("view", star);
      yield* p.apply();
      yield* p.command("ALTER TABLE events ADD COLUMN extra UInt8");
      const race = yield* racing(
        (url, args, failure) => p.at(url)(args, failure),
        p.url,
        /^\s*DROP VIEW v/,
        Effect.forEach(
          [
            "RENAME TABLE events TO aside",
            "CREATE TABLE events (id UInt32, extra UInt8) ENGINE=MergeTree ORDER BY id",
          ],
          (sql) => p.command(sql),
        ),
        ["--allow-destructive"],
        /events: It was replaced after the preview.* This statement was not sent.* Of 3 statements, the first 1 ran. No later statement was sent/,
      );
      expect(race.sent(/^\s*ALTER TABLE/)).toHaveLength(0);
    }),
  );

  it.effect("never sends a statement twice after a lost response", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.addMigration("view", create);
      yield* p.apply();
      yield* p.command("CREATE OR REPLACE VIEW v AS SELECT toUInt32(7) AS id");
      const { confirmation } = yield* p.exec(["schema", "restore"]);
      const drop = /^\s*DROP VIEW v/;
      const lossy = yield* proxy(p.url, {
        rules: [{ match: drop, fault: "loseResponse" }],
      });
      yield* p.at(lossy.url)(
        ["schema", "restore", "--confirm", confirmation],
        /v: The response was lost.* DROP VIEW v; Clickbox does not send it again.* query ID is [0-9a-f-]{36}.*system.processes.* No later statement was sent/,
      );
      expect(lossy.sent(drop)).toHaveLength(1);
      expect(lossy.sent(/^\s*CREATE VIEW/)).toHaveLength(0);
      // The drop ran, so the next preview only creates the view.
      expect((yield* reconciled(p, "restore")).sql).toHaveLength(1);
      yield* p.clean;
    }),
  );

  it.effect("finds unmanaged objects that read a view", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.addMigration(
        "view",
        "ALTER TABLE events ADD COLUMN n UInt8;\nALTER TABLE events ADD COLUMN m UInt8;\n" +
          create,
      );
      yield* p.apply();
      yield* p.command("CREATE VIEW reader AS SELECT id FROM v");
      // The view itself is managed, so it does not stop this.
      yield* p.addMigration("column", "ALTER TABLE events DROP COLUMN n");
      yield* p.apply();
      for (const sql of [replace, "DROP VIEW v"]) {
        const dir = yield* p.addMigration("change", sql);
        yield* p.exec(
          ["migrate", "plan"],
          /Live dependency from \w+\.reader reads v/,
        );
        yield* p.fs.remove(`${p.migrations}/${dir}`, { recursive: true });
      }
      // Adding a column does not change what v returns.
      yield* p.addMigration("add", "ALTER TABLE events ADD COLUMN k UInt8");
      yield* p.apply();
      yield* p.command("DROP VIEW reader");
      yield* p.addMigration("change", replace);
      yield* p.command(
        "CREATE TABLE checked (id UInt32, CONSTRAINT c CHECK id IN (SELECT id FROM v)) ENGINE=MergeTree ORDER BY id",
      );
      yield* p.exec(
        ["migrate", "plan"],
        /Live dependency from \w+\.checked uses v/,
      );
      yield* p.command("DROP TABLE checked");
      yield* p.apply();
      yield* p.clean;
    }),
  );
});
