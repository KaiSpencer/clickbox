import { execFile } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { keyFunctions } from "@clickbox/core/functions";
import { expect } from "@effect/vitest";
import { Effect } from "effect";
import { cli, clickbox, clickboxJson } from "./fixtures.ts";
import * as lookups from "../packages/migrations/test/lookup-cases.ts";
import { load } from "../packages/migrations/src/source.ts";
import { proxy, type Rule } from "./proxy.ts";
import {
  baseUrl,
  connect,
  createUsers,
  database,
  emptyProject,
  oldAnalyzer,
  role,
  serverTests,
} from "./server.ts";
import { userName } from "./setup.ts";

const src =
  "CREATE TABLE src (id UInt64, name String, n UInt8) ENGINE=MergeTree ORDER BY id";
const dictionary = (source: string) =>
  `CREATE DICTIONARY d (id UInt64, name String) PRIMARY KEY id SOURCE(${source}) LAYOUT(HASHED()) LIFETIME(300)`;
const d = dictionary("CLICKHOUSE(TABLE 'src')");
// Clickbox does not say whether it uses d, and never shows any of this.
const other =
  "CREATE DICTIONARY other (id UInt64, x String) PRIMARY KEY id SOURCE(CLICKHOUSE(QUERY 'SELECT id, ''TOPSECRET'' AS x FROM d')) LAYOUT(FLAT()) LIFETIME(1)";
const CREATE = /^CREATE DICTIONARY/;
const DROP = /^DROP DICTIONARY/;
const REPLACE = /^CREATE OR REPLACE DICTIONARY/;
const replace = (sql: string) => sql.replace("CREATE", "CREATE OR REPLACE");
const flat = replace(d).replace("HASHED", "FLAT");
// Without the attribute name.
const less = replace(d).replace("name String", "n UInt8");

const project = Effect.gen(function* () {
  const p = yield* emptyProject;
  yield* p.fs.remove(p.dir + "/schema/events.sql");
  // Clickbox looks for the name in every dictionary that the account can see,
  // and other tests on this server have some with the same name.
  const { url } = createUsers
    ? yield* role(p.url, [
        `ALL ON ${p.database}.*`,
        `ALL ON ${p.journal}`,
        `ALL ON ${p.backfills}`,
        "CREATE DATABASE ON clickbox.*",
      ])
    : p;
  const run = (args: string[], failure?: RegExp, on = url) =>
    clickboxJson(
      [...args, p.migrations],
      on,
      failure,
      p.cwd,
    ) as Effect.Effect<any>;
  const apply = (failure?: RegExp, on = url) =>
    Effect.gen(function* () {
      const { confirmation } = yield* run(["migrate", "plan"]);
      const confirm = confirmation ? ["--confirm", confirmation] : [];
      return yield* run(["migrate", "apply", ...confirm], failure, on);
    });
  yield* p.addMigration("src", src);
  yield* apply();
  return {
    ...p,
    admin: p.url,
    url,
    run,
    apply,
    add: (name: string, sql: string) =>
      Effect.map(p.addMigration(name, sql), (dir) => dir + "/migration.sql"),
    phases: (path: string) =>
      Effect.map(
        p.rows(
          `SELECT phase FROM ${p.journal} WHERE database_name = currentDatabase() AND path = '${path}' ORDER BY phase`,
        ),
        (rows) => (rows as { phase: string }[]).map((r) => r.phase),
      ),
    clean: Effect.gen(function* () {
      expect(yield* run(["migrate", "status"])).toMatchObject({ pending: 0 });
      expect(yield* run(["schema", "diff"])).toMatchObject({ changes: [] });
    }),
  };
});

// A dictionary connects as its own user, and only one without a password works.
const loadable = Effect.fnUntraced(function* (
  p: Effect.Success<typeof project>,
) {
  const admin = yield* connect(baseUrl());
  const user = userName();
  yield* Effect.acquireRelease(
    Effect.promise(() =>
      admin.command({
        query: `CREATE USER ${user} IDENTIFIED WITH no_password`,
      }),
    ),
    () =>
      Effect.promise(() =>
        admin.command({ query: "DROP USER IF EXISTS " + user }),
      ),
  );
  yield* p.command(`GRANT SELECT ON ${p.database}.src TO ${user}`);
  return dictionary(`CLICKHOUSE(USER '${user}' TABLE 'src')`);
});

// Applies while somebody changes the target after the last check of the plan, and
// after the statement `after` was sent. With `started`, apply has also recorded
// the attempt, and with `during` it sends such a request after that.
const meanwhile = Effect.fnUntraced(function* (
  p: Effect.Success<typeof project>,
  reason: RegExp,
  changes: readonly string[],
  {
    after,
    started,
    during,
  }: { after?: RegExp; started?: boolean; during?: RegExp } = {},
) {
  const arrived = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const hold: Rule = {
    // The first read before the attempt is recorded.
    match: (r) =>
      during
        ? during.test(r.sql) && slow.sent(/"phase":"started"/).length > 0
        : started
          ? /"phase":"started"/.test(r.sql)
          : /FROM system\.tables/.test(r.sql) &&
            r.params.has("param_target") &&
            (!after || slow.sent(after).length > 0),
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
      p.apply(reason, slow.url),
      Effect.gen(function* () {
        yield* Effect.promise(() => arrived.promise);
        for (const change of changes) yield* p.command(change);
        gate.resolve();
      }),
    ],
    { concurrency: 2 },
  );
  return slow;
});

serverTests("Dictionaries", (it) => {
  it.effect.runIf(createUsers)("creates, loads and drops one", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.command("INSERT INTO src VALUES (1, 'one', 1)");
      yield* p.add("d", yield* loadable(p));
      const plan = yield* p.run(["migrate", "plan"]);
      expect(plan.confirmation).toBeFalsy();
      expect(plan.statements[0].warning).toContain(
        "Clickbox has not contacted the source.",
      );
      yield* p.apply();
      yield* p.clean;
      expect(
        yield* p.rows("SELECT dictGet('d', 'name', toUInt64(1)) AS name"),
      ).toEqual([{ name: "one" }]);

      yield* p.add("drop", "DROP DICTIONARY d");
      expect((yield* p.run(["migrate", "plan"])).confirmation).toBeTruthy();
      yield* p.apply();
      yield* p.clean;
      expect(yield* p.rows("EXISTS DICTIONARY d")).toEqual([{ result: 0 }]);
    }),
  );

  it.effect.each([
    ["CREATE", CREATE, d, undefined],
    ["DROP", DROP, "DROP DICTIONARY d", d],
    ["CREATE OR REPLACE", REPLACE, flat, d],
    // Only its UUID shows that this one ran.
    ["the same definition", REPLACE, replace(d), d],
  ] as const)("resolves %s after a lost answer", ([, match, sql, before]) =>
    Effect.gen(function* () {
      const p = yield* project;
      if (before) {
        yield* p.add("before", before);
        yield* p.apply();
      }
      const path = yield* p.add("change", sql);
      const faulty = yield* proxy(p.url, {
        rules: [{ match, fault: "loseResponse", once: true }],
      });
      yield* p.apply(/Unknown outcome/, faulty.url);
      yield* p.run(["migrate", "apply"], /Unknown outcome/, faulty.url);
      expect(faulty.sent(match)).toHaveLength(1);
      yield* p.run(["migrate", "resolve", faulty.sent(match)[0]!.queryId!]);
      expect(yield* p.phases(path)).toEqual(["started", "unknown", "verified"]);
      yield* p.clean;
    }),
  );

  it.effect("does not resolve a CREATE that may still arrive", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.add("d", d);
      const faulty = yield* proxy(p.url, {
        rules: [{ match: CREATE, fault: "close" }],
      });
      yield* p.apply(/Unknown outcome/, faulty.url);
      const attempt = faulty.requests.find((r) => CREATE.test(r.sql))!.queryId!;
      yield* p.run(
        ["migrate", "resolve", attempt],
        /cannot prove|Cannot prove/,
      );
      // Neither does another definition under its name.
      yield* p.command(d.replace("HASHED", "FLAT"));
      yield* p.run(
        ["migrate", "resolve", attempt],
        /Cannot prove the intended change/,
      );
      yield* p.run(["migrate", "apply"], /Unknown outcome/);
    }),
  );

  it.effect("does not resolve a replacement that may still arrive", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.add("d", d);
      yield* p.apply();
      yield* p.add("same", replace(d));
      const faulty = yield* proxy(p.url, {
        rules: [{ match: REPLACE, fault: "close" }],
      });
      yield* p.apply(/Unknown outcome/, faulty.url);
      const attempt = faulty.requests.find((r) =>
        REPLACE.test(r.sql),
      )!.queryId!;
      const unproven = /Cannot prove the intended change/;
      // The old dictionary has this definition too.
      yield* p.run(
        ["migrate", "resolve", attempt],
        /d is still the dictionary from before this statement/,
      );
      yield* p.command(flat);
      yield* p.run(["migrate", "resolve", attempt], unproven);
      yield* p.run(["migrate", "apply"], /Unknown outcome/, faulty.url);
      expect(faulty.requests.filter((r) => REPLACE.test(r.sql))).toHaveLength(
        1,
      );
      yield* p.command(replace(d));
      yield* p.run(["migrate", "resolve", attempt]);
      yield* p.clean;
    }),
  );

  const T = "CREATE TABLE d (id UInt64) ENGINE=MergeTree ORDER BY id";
  const kept = /d is not the dictionary that was planned/;
  it.effect.each([
    ["another dictionary", ["DROP DICTIONARY d", d], kept],
    ["a table", ["DROP DICTIONARY d", T], kept],
    [
      "one that changes during the checks",
      ["DROP DICTIONARY d", d],
      kept,
      /FROM system\.dictionaries/,
    ],
    [
      "one that a default started to use",
      [
        "CREATE TABLE other (id UInt64, x String DEFAULT dictGet('d', 'name', id)) ENGINE=MergeTree ORDER BY id",
      ],
      /other uses d/,
    ],
    [
      "one next to a new dictionary",
      [other],
      /Dictionary \S+\.other is new since the approval/,
    ],
  ] as const)("does not replace %s", ([, changes, reason, during]) =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.add("d", d);
      yield* p.apply();
      const path = yield* p.add("less", less);
      const slow = yield* meanwhile(p, reason, changes, {
        started: true,
        ...(during && { during }),
      });
      expect(slow.sent(REPLACE)).toHaveLength(0);
      expect(yield* p.phases(path)).toEqual(["failed", "started"]);
    }),
  );

  it.effect(
    "checks other uses only if a replacement takes something away",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        yield* p.add("d", d);
        yield* p.apply();
        yield* p.command(
          "CREATE TABLE used (id UInt64, x String DEFAULT dictGet('d', 'name', id)) ENGINE=MergeTree ORDER BY id",
        );
        yield* p.command(other);
        yield* p.add("flat", flat);
        const harmless = yield* p.run(["migrate", "plan"]);
        expect(harmless.confirmation).toBeTruthy();
        expect(harmless.statements[0].warning).toContain(
          "has to load the dictionary again",
        );
        expect(harmless.statements[0].warning).not.toContain("other");
        yield* p.apply();
        yield* p.add("less", less);
        yield* p.run(["migrate", "plan"], /used uses d/);
        yield* p.command("DROP TABLE used SYNC");
        yield* p.command("DROP DICTIONARY other");
        const { confirmation } = yield* p.run(["migrate", "plan"]);
        yield* p.command(other);
        yield* p.run(
          ["migrate", "apply", "--confirm", confirmation],
          /require current approval/,
        );
        const plan = yield* p.run(["migrate", "plan"]);
        expect(plan.statements[0].warning).toContain(
          `No migration created these dictionaries: ${p.database}.other. `,
        );
        expect(JSON.stringify(plan)).not.toContain("TOPSECRET");
        yield* p.apply();
        yield* p.clean;
      }),
  );

  // What Clickbox relies on when it replaces a dictionary.
  it.effect("ClickHouse replaces a dictionary as expected", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const uuid = Effect.map(
        p.rows(
          "SELECT toString(uuid) AS uuid FROM system.tables WHERE database = currentDatabase() AND name = 'd'",
        ),
        (rows) => (rows as { uuid: string }[])[0]!.uuid,
      );
      yield* p.command(d);
      const first = yield* uuid;
      yield* p.command(replace(d));
      const second = yield* uuid;
      expect(second).not.toBe(first);
      // It does not contact the source.
      yield* p.command(replace(dictionary("CLICKHOUSE(TABLE 'missing')")));
      expect(yield* uuid).not.toBe(second);
      expect(
        yield* p.rows(
          "SELECT status FROM system.dictionaries WHERE database = currentDatabase()",
        ),
      ).toEqual([{ status: "NOT_LOADED" }]);
      const code = (sql: string) =>
        p.command(sql).pipe(
          Effect.flip,
          Effect.map(
            (error) => /"code":\s*"?(\d+)/.exec(JSON.stringify(error))?.[1],
          ),
        );
      // A default of the new source table uses the dictionary.
      yield* p.command(
        "CREATE TABLE loop (id UInt64, name String DEFAULT dictGet('d', 'name', id)) ENGINE=MergeTree ORDER BY id",
      );
      expect(yield* code(replace(dictionary("CLICKHOUSE(TABLE 'loop')")))).toBe(
        "269",
      );
      for (const [name, sql] of [
        ["t", "CREATE TABLE t (id UInt64) ENGINE=MergeTree ORDER BY id"],
        ["v", "CREATE VIEW v AS SELECT id FROM src"],
      ] as const) {
        yield* p.command(sql);
        expect(
          yield* code(replace(d).replace("DICTIONARY d", "DICTIONARY " + name)),
        ).toBe("80");
        expect(yield* p.rows("SELECT id FROM " + name)).toEqual([]);
      }
    }),
  );

  // Somebody changes the target after the plan was approved, and after apply
  // checked it.
  it.effect.each([
    [
      "CREATE over the same dictionary",
      undefined,
      d,
      [d],
      /d exists, but no migration created it/,
    ],
    [
      "DROP of another dictionary",
      d,
      "DROP DICTIONARY d",
      ["DROP DICTIONARY d", d.replace("HASHED", "FLAT")],
      /d is not the dictionary that was planned/,
    ],
    [
      "DROP of a table",
      d,
      "DROP DICTIONARY d",
      ["DROP DICTIONARY d", T],
      /d is not the dictionary that was planned/,
    ],
    [
      "DROP after another dictionary was created",
      d,
      "DROP DICTIONARY d",
      [other],
      /Dictionary \S+\.other is new since the approval/,
    ],
    [
      "DROP of one that changes during the checks",
      d,
      "DROP DICTIONARY d",
      ["DROP DICTIONARY d", d.replace("HASHED", "FLAT")],
      /d is not the dictionary that was planned/,
      /FROM system\.dictionaries/,
    ],
    // Creating the view loads the dictionary, which needs a user of its own.
    ...(createUsers
      ? ([
          [
            "DROP after a view started to use it",
            d,
            "DROP DICTIONARY d",
            ["CREATE VIEW other AS SELECT name FROM dictionary('d')"],
            /other uses d/,
          ],
        ] as const)
      : []),
  ] as const)("does not send %s", ([, before, sql, changes, reason, during]) =>
    Effect.gen(function* () {
      const p = yield* project;
      if (before) {
        yield* p.add("before", createUsers ? yield* loadable(p) : before);
        yield* p.apply();
      }
      const path = yield* p.add("change", sql);
      const started = DROP.test(sql);
      const slow = yield* meanwhile(p, reason, changes, {
        started,
        ...(during && { during }),
      });
      expect(slow.sent(CREATE)).toHaveLength(0);
      expect(slow.sent(DROP)).toHaveLength(0);
      expect(yield* p.phases(path)).toEqual(
        started ? ["failed", "started"] : [],
      );
    }),
  );

  it.effect.runIf(createUsers)(
    "does not drop one that something started to read as a table",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        yield* p.add("d", yield* loadable(p));
        yield* p.apply();
        yield* p.add("drop", "DROP DICTIONARY d");
        for (const sql of [
          "VIEW other AS SELECT name FROM d",
          "VIEW other AS SELECT s.id AS id FROM src AS s INNER JOIN d ON d.id = s.id",
          "VIEW other AS SELECT id FROM src WHERE (id, name) IN d",
          "VIEW other AS SELECT id FROM src WHERE id IN (SELECT id FROM d)",
          "TABLE other (id UInt64) ENGINE=Merge(currentDatabase(), '^d$')",
          "TABLE other (id UInt64, CONSTRAINT c CHECK id IN (SELECT id FROM d)) ENGINE=MergeTree ORDER BY id",
        ]) {
          const slow = yield* meanwhile(
            p,
            /Live dependency .*other/,
            ["CREATE " + sql],
            { started: true },
          );
          expect(slow.sent(DROP), sql).toHaveLength(0);
          yield* p.command("DROP TABLE other SYNC");
        }
        yield* p.apply();
        yield* p.clean;
      }),
  );

  it.effect("does not drop another one than the same run created", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.add("d", d);
      const path = yield* p.add("drop", "DROP DICTIONARY d");
      const slow = yield* meanwhile(
        p,
        /d is not the dictionary that was planned/,
        ["DROP DICTIONARY d", d],
        { after: CREATE },
      );
      expect(slow.sent(CREATE)).toHaveLength(1);
      expect(slow.sent(DROP)).toHaveLength(0);
      expect(yield* p.phases(path)).toEqual(["failed", "started"]);
    }),
  );

  // These releases create the dictionary without the grant. This fails if another
  // one does so too, or if one of these does not any more.
  const unchecked = /^26\.[4-7]\./;
  it.effect.runIf(createUsers)(
    "names a missing grant on a named collection, and can try again",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        const path = yield* p.add(
          "d",
          dictionary("MYSQL(NAME no_such_collection TABLE 'users')"),
        );
        const [server] = yield* p.rows("SELECT version() AS version");
        if (unchecked.test((server as { version: string }).version)) {
          yield* p.apply();
          expect(yield* p.phases(path)).toEqual(["started", "succeeded"]);
          expect(yield* p.rows("EXISTS DICTIONARY d")).toEqual([{ result: 1 }]);
          return;
        }
        for (let i = 0; i < 2; i++)
          yield* p.apply(
            /ACCESS_DENIED.*Missing grant NAMED COLLECTION ON no_such_collection/,
          );
        expect(yield* p.phases(path)).toEqual([
          "failed",
          "failed",
          "started",
          "started",
        ]);
        expect(yield* p.rows("EXISTS DICTIONARY d")).toEqual([{ result: 0 }]);
      }),
  );

  it.effect("reverts a migration with a dictionary", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.fs.remove(p.dir + "/schema", { recursive: true });
      yield* p.add("d", d);
      const view =
        "CREATE VIEW v AS SELECT id, dictGet('d', 'n', id) AS n FROM src";
      const path = yield* p.add(
        "more",
        `${replace(d).replace("name String", "name String, n UInt8")};\n${view}`,
      );
      yield* p.apply();
      const undo = ["migrate", "revert", dirname(path)];
      yield* p.run(undo, /v: Refusing automatic view deletion/);
      const { sql } = yield* p.run([...undo, "--drop-view", "v"]);
      expect(sql).toEqual(["DROP VIEW v;", expect.stringMatching(REPLACE)]);
      yield* p.apply();
      yield* p.clean;
    }),
  );

  it.effect("accepts an index and a projection with the name source", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.add(
        "t",
        "CREATE TABLE t (a UInt64, source String, INDEX source (lower(source)) TYPE bloom_filter GRANULARITY 1) ENGINE=MergeTree ORDER BY a",
      );
      yield* p.add(
        "index",
        "ALTER TABLE src ADD INDEX source (lower(name)) TYPE bloom_filter GRANULARITY 1",
      );
      yield* p.add(
        "projection",
        "ALTER TABLE t ADD PROJECTION source (SELECT (a), count() GROUP BY a)",
      );
      yield* p.apply();
      yield* p.clean;
    }),
  );

  for (const [what, sql, reason] of [
    [
      "a default",
      "CREATE TABLE other (id UInt64, x String DEFAULT dictGet('d', 'name', id)) ENGINE=MergeTree ORDER BY id",
      /other uses d/,
    ],
    [
      "a materialized view",
      "CREATE MATERIALIZED VIEW other ENGINE=MergeTree ORDER BY id AS SELECT id, dictGetOrDefault(d, 'name', id, '') AS x FROM src",
      /other uses d/,
    ],
    [
      "a view that reads it as a table",
      "CREATE VIEW other AS SELECT name FROM dictionary('d')",
      /other uses d/,
    ],
    [
      "a table of the Dictionary engine",
      "CREATE TABLE other (id UInt64, name String) ENGINE=Dictionary('DB.d')",
      /other uses d/,
    ],
    [
      "a view with a computed name",
      "CREATE VIEW other AS SELECT dictGet(concat('', 'd'), 'name', id) AS x FROM src",
      /Cannot tell whether .*other .*uses d/,
    ],
  ] as const)
    it.effect.runIf(createUsers)(
      `keeps one that ${what} outside Clickbox uses`,
      () =>
        Effect.gen(function* () {
          const p = yield* project;
          yield* p.add("d", yield* loadable(p));
          yield* p.apply();
          yield* p.command(sql.replaceAll("DB.", p.database + "."));
          yield* p.add("drop", "DROP DICTIONARY d");
          yield* p.run(["migrate", "plan"], reason);
          yield* p.command("DROP TABLE other SYNC");
          yield* p.apply();
          yield* p.clean;
        }),
    );

  it.effect.runIf(createUsers)("looks values up in defaults and views", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.add("d", yield* loadable(p));
      yield* p.add(
        "uses",
        `CREATE TABLE o (id UInt64, name String, again String DEFAULT dictGet('d', 'name', id)) ENGINE=MergeTree ORDER BY id;
CREATE VIEW v AS SELECT id, dictGetOrDefault('d', 'name', id, '?') AS name FROM o;
CREATE MATERIALIZED VIEW mv TO o AS SELECT id, dictGet('d', 'name', id) AS name FROM src`,
      );
      yield* p.apply();
      yield* p.clean;
      // Creating them does not need the source.
      expect(
        yield* p.rows(
          "SELECT status FROM system.dictionaries WHERE database = currentDatabase()",
        ),
      ).toEqual([{ status: "NOT_LOADED" }]);
      yield* p.command("INSERT INTO src VALUES (1, 'one', 1)");
      yield* p.command("SYSTEM RELOAD DICTIONARY d");
      yield* p.command("INSERT INTO src VALUES (1, 'one', 1)");
      expect(
        yield* p.rows(
          "SELECT o.name AS name, again, v.name AS view FROM o JOIN v USING id WHERE o.name != '' LIMIT 1",
        ),
      ).toEqual([{ name: "one", again: "one", view: "one" }]);

      const early = yield* p.add("early", "DROP DICTIONARY d");
      yield* p.run(
        ["migrate", "plan"],
        /is used by the DEFAULT expression of o\.again/,
      );
      yield* p.fs.remove(join(p.migrations, dirname(early)), {
        recursive: true,
      });
      // The same run removes every use first.
      yield* p.add(
        "drop",
        "DROP VIEW mv;\nDROP VIEW v;\nALTER TABLE o DROP COLUMN again;\nDROP DICTIONARY d",
      );
      yield* p.apply();
      yield* p.clean;
      expect(yield* p.rows("EXISTS DICTIONARY d")).toEqual([{ result: 0 }]);
    }),
  );

  it.effect("decides no type with a key that typed queries accept", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.command(
        "CREATE TABLE t (id UInt64, code String, stored UInt64 MATERIALIZED 1, written UInt64 DEFAULT 1) ENGINE=MergeTree ORDER BY id",
      );
      yield* p.command("CREATE VIEW one AS SELECT 1 AS k");
      // ClickHouse accepts only a constant as the second value of tupleElement.
      const folded = (key: string, from: string, analyzer: number) =>
        p
          .rows(
            `DESCRIBE (SELECT tupleElement((1, 'x'), if(toString(${key}) = '1', 2, 1)) AS x FROM ${from}) SETTINGS enable_analyzer = ${analyzer}`,
          )
          .pipe(
            Effect.as(true),
            Effect.catch((error) =>
              /must be a constant/.test(String(error.cause))
                ? Effect.succeed(false)
                : Effect.fail(error),
            ),
          );
      const calls = keyFunctions.flatMap((name) =>
        name === "CAST"
          ? ["String", "Nullable(UInt8)", "Enum8('a' = 1)"].map(
              (type) => `CAST(code AS ${type})`,
            )
          : name === "concat"
            ? ["concat(code)", "concat(code, '')", "concat('', code)"]
            : [`${name}(code)`],
      );
      const analyzers = (yield* oldAnalyzer(p.rows)) ? [0, 1] : [1];
      for (const [key, from] of [
        ...[...calls, "id", "(1, id)", "stored", "written"].map(
          (key) => [key, "t"] as const,
        ),
        ["k", "one"],
        ["s.k", "(SELECT 1 AS k) AS s"],
        ["c.k", "(WITH c AS (SELECT 1 AS k) SELECT k FROM c) AS c"],
        ["src.n", "t LEFT JOIN src ON src.id = t.id"],
        ["k", "t CROSS JOIN one"],
        ["a", "t ARRAY JOIN [1] AS a"],
      ] as const) {
        for (const analyzer of analyzers)
          expect(yield* folded(key, from, analyzer), key + from).toBe(false);
      }
      // ClickHouse does run these early, so such a key makes the row type dynamic.
      for (const key of ["if(1, 1, id)", "toTypeName(id)"])
        expect(yield* folded(key, "t", 1), key).toBe(true);
    }),
  );

  // The replay decides this with the embedded version, for every server.
  it.effect("runs the same lookups early as the replay", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.command("DROP TABLE src");
      for (const sql of lookups.setup) yield* p.command(sql);
      for (const [cases, early] of [
        [lookups.accepted, false],
        [lookups.refused, true],
      ] as const)
        for (const sql of cases) {
          yield* p.command(d);
          yield* p.command("CREATE TABLE copy AS t");
          // The source can refuse the user, so this can fail.
          yield* Effect.exit(p.command(sql.replace("TABLE t ", "TABLE copy ")));
          const [{ status }] = (yield* p.rows(
            "SELECT status FROM system.dictionaries WHERE database = currentDatabase()",
          )) as [{ status: string }];
          expect(status !== "NOT_LOADED", sql).toBe(early);
          yield* p.command("DROP VIEW IF EXISTS v");
          yield* p.command("DROP TABLE copy SYNC");
          yield* p.command("DROP DICTIONARY d");
        }
    }),
  );

  it.effect(
    "refuses a lookup that would need the source, before it sends",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        yield* p.fs.remove(p.dir + "/schema", { recursive: true });
        yield* p.add("d", d);
        yield* p.apply();
        yield* p.add(
          "seed",
          "INSERT INTO src (id, name, n) VALUES (1, 'a', 1)",
        );
        const path = yield* p.add(
          "early",
          "CREATE TABLE t (id UInt64, k UInt64 DEFAULT 1, x String DEFAULT dictGet('d', 'name', k)) ENGINE=MergeTree ORDER BY id",
        );
        const reason =
          /early\/migration\.sql.*already needs the rows of the dictionary d /s;
        for (const command of ["plan", "apply"])
          yield* p.run(["migrate", command], reason);
        // It cannot know whether the statement is applied.
        const { warnings } = yield* p.run(["migrate", "check"]);
        expect(warnings).toEqual([
          {
            path,
            reason: expect.stringMatching(
              /plan refuses this statement if no part/,
            ),
          },
        ]);
        expect(yield* p.phases(path)).toEqual([]);
        expect(yield* p.rows("SELECT id FROM src")).toEqual([]);
      }),
  );

  // As after an update of Clickbox, whose newer engine finds more such keys.
  it.effect.runIf(createUsers)(
    "goes on after an applied lookup that needs the source",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        yield* p.fs.remove(p.dir + "/schema", { recursive: true });
        yield* p.add("d", yield* loadable(p));
        yield* p.apply();
        yield* p.command("INSERT INTO src VALUES (1, 'one', 1)");
        const early =
          "CREATE TABLE t (id UInt64, k UInt64 DEFAULT 1, x String DEFAULT dictGet('d', 'name', k)) ENGINE=MergeTree ORDER BY id";
        yield* p.add("early", early + ";\nALTER TABLE t ADD COLUMN y UInt8");
        yield* p.run(["migrate", "plan"], /already needs the rows/);
        // The first statement ran, and its answer was lost.
        yield* p.command(early);
        const { path, digest } = (yield* load(p.migrations)).at(-2)!;
        const attempt = crypto.randomUUID();
        yield* p.command(
          `INSERT INTO ${p.journal} (project, database_name, path, digest, attempt, phase) SELECT project, database_name, '${path}', '${digest}', '${attempt}', arrayJoin(['started', 'unknown']) FROM ${p.journal} WHERE phase = 'succeeded' AND database_name = currentDatabase() LIMIT 2`,
        );
        yield* p.run(["migrate", "plan"], /Unknown outcome/);
        yield* p.run(["migrate", "resolve", attempt]);
        yield* p.apply();
        yield* p.add("later", "ALTER TABLE t ADD COLUMN z UInt8");
        yield* p.apply();
        yield* p.clean;
      }),
  );

  const lookedUp =
    "CREATE TABLE t (id UInt64, x UInt8 DEFAULT dictHas('d', id)) ENGINE=MergeTree ORDER BY id";
  // As if this server had looked a value up that decides the type.
  const otherType: Rule = {
    match: /^CREATE TABLE t /,
    fault: { rewrite: (sql) => sql.replace("x UInt8", "x UInt16") },
  };
  it.effect("stops if a new column has another type than in the replay", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.add("d", d);
      yield* p.apply();
      yield* p.add("x", lookedUp);
      const server = yield* proxy(p.url, { rules: [otherType] });
      yield* p.apply(/Target verification failed after apply/, server.url);
      yield* p.run(["migrate", "plan"], /Managed schema drift/);
    }),
  );

  it.effect("also compares the result in a project without an ID", () =>
    Effect.gen(function* () {
      const p = yield* emptyProject;
      yield* p.fs.remove(p.dir + "/schema/events.sql");
      // Later migrations follow the format of this one.
      const first = p.migrations + "/20260101000000_src";
      yield* p.fs.makeDirectory(first, { recursive: true });
      yield* p.fs.writeFileString(first + "/001_src.sql", src + ";\n");
      yield* p.addMigration("d", d);
      yield* p.exec(["migrate", "apply"]);
      expect(yield* p.fs.exists(p.migrations + "/.clickbox.json")).toBe(false);
      yield* p.addMigration("t", lookedUp);
      const server = yield* proxy(p.url, { rules: [otherType] });
      yield* clickboxJson(
        ["migrate", "apply", p.migrations],
        server.url,
        /Target verification failed after apply/,
        p.cwd,
      );
      yield* p.exec(["migrate", "plan"], /Managed schema drift/);
    }),
  );

  it.effect("lists other dictionaries, and approves only those", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.add("d", d);
      yield* p.apply();
      yield* p.add("first", "ALTER TABLE src ADD COLUMN x UInt8");
      yield* p.add("drop", "DROP DICTIONARY d");
      const before = yield* p.run(["migrate", "plan"]);
      expect(before.statements[1].warning).not.toContain("other");
      yield* p.command(other);
      yield* p.run(
        ["migrate", "apply", "--confirm", before.confirmation],
        /require current approval/,
      );
      yield* p.run(["migrate", "apply"], /require current approval/);
      expect(yield* p.run(["migrate", "status"])).toMatchObject({ pending: 2 });
      const plan = yield* p.run(["migrate", "plan"]);
      expect(plan.statements[1].warning).toContain(
        `No migration created these dictionaries: ${p.database}.other. `,
      );
      expect(plan.statements[1].warning).toContain(
        "did not check whether one of them uses d",
      );
      expect(JSON.stringify(plan)).not.toContain("TOPSECRET");
      yield* p.apply();
      yield* p.clean;
    }),
  );

  it.effect.runIf(createUsers)(
    "says that an account may not see every dictionary",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        yield* p.add("d", d);
        yield* p.apply();
        const elsewhere = yield* database;
        yield* p.command(other.replace("other", elsewhere.name + ".other"));
        yield* p.add("drop", "DROP DICTIONARY d");
        const warning = (url: string) =>
          Effect.map(
            p.run(["migrate", "plan"], undefined, url),
            (plan) => plan.statements[0].warning as string,
          );
        const limited = yield* warning(p.url);
        expect(limited).toContain("may not see every dictionary and database");
        expect(limited).not.toContain(elsewhere.name);
        const full = yield* warning(p.admin);
        expect(full).toContain("No migration created these dictionaries");
        expect(full).not.toContain("may not see");
        yield* p.apply();
        yield* p.clean;
      }),
  );

  it.effect("lists a dictionary from a file of the server", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.add("d", d);
      yield* p.apply();
      yield* p.add("drop", "DROP DICTIONARY d");
      const configured = yield* proxy(p.url, {
        rules: [
          {
            match: /FROM system\.dictionaries/,
            fault: {
              rewrite: (body) =>
                body.replace(
                  /^[^]* ORDER BY db,name/,
                  "SELECT '' AS db,'cfg' AS name,'' AS uuid",
                ),
            },
          },
        ],
      });
      const plan = yield* p.run(["migrate", "plan"], undefined, configured.url);
      expect(plan.statements[0].warning).toMatch(/dictionaries: (.*, )?cfg\. /);
    }),
  );

  it.effect("finds a name that is taken, and a changed source", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.command(T);
      yield* p.add("d", d);
      yield* p.run(["migrate", "plan"], /Existing unmanaged object d/);
      yield* p.command("DROP TABLE d SYNC");
      yield* p.apply();
      yield* p.add("n", "ALTER TABLE src DROP COLUMN n");
      yield* p.apply();
      const path = yield* p.add("name", "ALTER TABLE src DROP COLUMN name");
      yield* p.run(["migrate", "plan"], /Dictionary d reads src\.name/);
      yield* p.fs.remove(join(p.migrations, path, ".."), { recursive: true });
      yield* p.clean;
    }),
  );

  // Clickbox refuses QUERY, and every server shows it, so this needs no server
  // that is set to show passwords.
  const marker = "TOPSECRET";
  // Also as hexadecimal, or with the characters that stand for a byte.
  const shown = new RegExp(
    `${marker}|${Buffer.from(marker).toString("hex")}|\\0|\\\\u0000|[\uDC80-\uDCFF]|\\\\udc`,
    "i",
  );
  it.effect.each([
    ["", marker],
    // Clickbox reads such a definition as hexadecimal.
    [" with bytes that are not UTF-8", marker + "\\\\xFF"],
  ])("never shows a definition that it would refuse%s", ([, value]) =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.add("d", d);
      yield* p.apply();
      yield* p.command("DROP DICTIONARY d");
      yield* p.command(
        dictionary(`CLICKHOUSE(QUERY 'SELECT id, ''${value}'' FROM src')`),
      );
      expect(
        JSON.stringify(
          yield* p.rows(
            "SELECT create_table_query AS sql FROM system.tables WHERE database = currentDatabase() AND name = 'd'",
          ),
        ),
      ).toContain(marker);
      yield* p.fs.makeDirectory(p.dir + "/queries");
      yield* p.file("queries/read.sql", "SELECT id FROM src");
      yield* p.file("queries/d.sql", "SELECT id FROM d");
      yield* p.add("next", "ALTER TABLE src ADD COLUMN x UInt8");
      const at = [p.migrations];
      const refused = /has inline credentials, or something else/;
      const commands: (readonly [string[], RegExp])[] = [
        [["schema", "diff", ...at], /not shown: it has inline credentials/],
        [["migrate", "plan", ...at], /Managed schema drift/],
        [["migrate", "apply", ...at], /Managed schema drift/],
        [["migrate", "status", ...at], /pending/],
        [["explain", "queries/d.sql"], /its engine is Dictionary/],
        [["explain", "queries/read.sql"], /src/],
        [["insights"], /Read from one server/],
        [["insights", "--untagged"], /Read from one server/],
        [["migrate", "adopt", p.dir + "/new/migrations"], refused],
        [
          ["migrate", "adopt", p.dir + "/new/migrations", "--table", "d"],
          refused,
        ],
        [["schema", "pull", "--external", "--table", "d", ...at], refused],
      ];
      const show = Effect.fnUntraced(function* (
        args: string[],
        expected: RegExp,
      ) {
        // In a process of its own, because that also has logs.
        const output = yield* Effect.promise(
          () =>
            new Promise<string>((done) =>
              execFile(
                process.execPath,
                [cli, ...args],
                { cwd: p.cwd, env: { ...process.env, CLICKBOX_URL: p.admin } },
                (_, stdout, stderr) => done(stdout + stderr),
              ),
            ),
        );
        expect(output, args.join(" ")).toMatch(expected);
        expect(output, args.join(" ")).not.toMatch(shown);
      });
      for (const [args, expected] of commands) {
        yield* show(args, expected);
        yield* show([...args, "--json"], /./);
      }
      yield* p.fs.remove(
        join(p.migrations, readdirSync(p.migrations).sort().at(-1)!),
        { recursive: true },
      );
      for (const action of ["accept", "restore", "push"])
        for (const json of [[], ["--json"]])
          yield* show(["schema", action, ...at, ...json], refused);
      const files = (dir: string): string[] =>
        readdirSync(dir).flatMap((name) => {
          const path = join(dir, name);
          return statSync(path).isDirectory() ? files(path) : [path];
        });
      // A recorded baseline is compared with what the target has now.
      const saved = p.dir + "/saved/migrations";
      yield* p.command(replace(d));
      yield* show(["migrate", "adopt", saved], /Check the definitions/);
      yield* p.command(
        replace(
          dictionary(`CLICKHOUSE(QUERY 'SELECT id, ''${value}'' FROM src')`),
        ),
      );
      for (const json of [[], ["--json"]])
        yield* show(["migrate", "adopt", "--apply", saved, ...json], refused);
      for (const file of files(p.dir))
        expect(readFileSync(file).includes(marker), file).toBe(false);
      expect(
        JSON.stringify(yield* p.rows(`SELECT * FROM ${p.journal}`)),
      ).not.toContain(marker);
    }),
  );

  it.effect("creates and drops dictionaries of schema/", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const t = (columns: string) =>
        `CREATE TABLE t (id UInt64${columns}) ENGINE=MergeTree ORDER BY id`;
      const looked = ", x String DEFAULT dictGet('d', 'name', id)";
      yield* p.file("schema/a.sql", t(looked));
      yield* p.file("schema/d.sql", d);
      yield* p.file("schema/src.sql", src);
      yield* p.run(["migrate", "generate", "all"]);
      yield* p.apply();
      yield* p.clean;
      yield* p.run(["migrate", "check"]);

      // The other commands work next to a dictionary that stays the same.
      const confirmed = Effect.fnUntraced(function* (action: string) {
        const args = ["schema", action, "--allow-destructive"];
        const { sql, confirmation } = yield* p.run(args);
        yield* p.run([...args, "--confirm", confirmation]);
        yield* p.clean;
        return sql.join() as string;
      });
      yield* p.command("ALTER TABLE t ADD COLUMN y UInt8");
      expect(yield* confirmed("restore")).toMatch(/^ALTER TABLE t DROP COLUMN/);
      yield* p.command(
        "ALTER TABLE t ADD COLUMN y UInt8 DEFAULT dictHas('d', id)",
      );
      expect(yield* confirmed("accept")).toMatch(/dictHas\('d', id\)/);
      const more = looked + ", y UInt8 DEFAULT dictHas('d', id)";
      yield* p.run(["migrate", "check"], /t/);
      yield* p.file("schema/a.sql", t(more + ", z UInt8"));
      expect((yield* p.run(["schema", "push"])).sql.join()).toContain(
        "ALTER TABLE t ADD COLUMN z UInt8",
      );
      // The dictionary reads this table.
      yield* p.file("schema/a.sql", t(more));
      yield* p.file(
        "schema/src.sql",
        src.replace("n UInt8", "n UInt8, m Int8"),
      );
      expect((yield* p.run(["schema", "push"])).sql.join()).toContain(
        "ALTER TABLE src ADD COLUMN m Int8",
      );
      yield* p.file("schema/src.sql", src.replace("name String, ", ""));
      yield* p.run(
        ["schema", "push", "--allow-destructive"],
        /d\.sql: .*reads src\.name/,
      );
      yield* p.file("schema/src.sql", src);
      yield* p.file("schema/d.sql", d.replace("300", "400"));
      expect((yield* p.run(["schema", "push"])).sql).toEqual([
        expect.stringMatching(REPLACE),
      ]);
      yield* p.run(["migrate", "check"], /^.*d: .*migrate generate/s);
      const uuid = p.rows(
        "SELECT uuid FROM system.tables WHERE database = currentDatabase() AND name = 'd'",
      );
      const old = yield* uuid;
      yield* p.run(["migrate", "generate", "next"]);
      yield* p.apply();
      yield* p.clean;
      yield* p.run(["migrate", "check"]);
      expect(yield* uuid).not.toEqual(old);

      yield* p.fs.remove(p.dir + "/schema/d.sql");
      yield* p.file("schema/a.sql", t(""));
      const missing =
        /create the dictionary d, but schema\/ has no file for it/;
      yield* p.run(["schema", "push"], missing);
      yield* p.run(["migrate", "check"], missing);
      const drop = ["migrate", "generate", "drop", "--allow-destructive"];
      yield* p.run(drop, missing);
      yield* p.run([...drop, "--drop-dictionary", "d"]);
      yield* p.apply();
      yield* p.clean;
      yield* p.run(["migrate", "check"]);
      expect(yield* p.rows("EXISTS DICTIONARY d")).toEqual([{ result: 0 }]);
    }),
  );

  it.effect("never shows the credentials of a file in schema/", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.file("schema/src.sql", src);
      yield* p.file(
        "schema/d.sql",
        dictionary(`CLICKHOUSE(TABLE 'src' PASSWORD '${marker}')`),
      );
      const seen = yield* proxy(p.url, {});
      for (const args of [
        ["migrate", "generate", "next"],
        ["migrate", "check"],
        ["schema", "push"],
      ])
        for (const json of [[], ["--json"]]) {
          const { exitCode, stdout, stderr } = yield* clickbox(
            [...args, p.migrations, ...json],
            seen.url,
            p.cwd,
          );
          expect(exitCode).not.toBe(0);
          expect(stdout + stderr).toMatch(/cannot have PASSWORD/);
          expect(stdout + stderr).not.toContain(marker);
        }
      expect(seen.requests.filter((r) => r.sql.includes(marker))).toEqual([]);
      expect(readdirSync(p.migrations).filter((n) => /next/.test(n))).toEqual(
        [],
      );
    }),
  );

  it.effect("tells bytes that are not UTF-8 apart", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const comment = (byte: string) => `${d} COMMENT 'caf\\x${byte}'`;
      yield* p.add("d", comment("E9"));
      yield* p.apply();
      yield* p.clean;
      yield* p.command("DROP DICTIONARY d");
      yield* p.command(comment("E8"));
      // It fails if there is drift.
      yield* p.run(["schema", "diff"], /"name":"d".*xE9.*xE8/s);
    }),
  );

  it.effect.each([
    ["new", dictionary],
    ["replacing", (source: string) => replace(dictionary(source))],
  ] as const)("sends nothing of a refused %s definition", ([, define]) =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.addMigration(
        "secret",
        `CREATE TABLE t (id UInt8) ENGINE=Memory;\n${define(`CLICKHOUSE(TABLE 'src' PASSWORD '${marker}')`)}`,
      );
      const seen = yield* proxy(p.url, {});
      for (const command of ["plan", "apply", "status"]) {
        const { exitCode, stdout, stderr } = yield* clickbox(
          ["migrate", command, p.migrations],
          seen.url,
          p.cwd,
        );
        expect(exitCode).not.toBe(0);
        expect(stdout + stderr).toMatch(/cannot have PASSWORD/);
        expect(stdout + stderr).not.toContain(marker);
      }
      expect(seen.requests.filter((r) => r.sql.includes(marker))).toEqual([]);
      expect(yield* p.rows("EXISTS TABLE t")).toEqual([{ result: 0 }]);
    }),
  );
});
