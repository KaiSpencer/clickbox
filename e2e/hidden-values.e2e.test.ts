import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { clickbox } from "./fixtures.ts";
import { emptyProject, serverTests } from "./server.ts";
import { proxy } from "./proxy.ts";
import { created, rebuildSql } from "./rebuild-project.ts";

const KEY = "a-secret-key";
const hmac = (key = KEY) => `hex(HMAC('sha256', s, '${key}'))`;
const table = (rest = "") =>
  `CREATE TABLE t (id UInt32, s String${rest}) ENGINE = MergeTree ORDER BY id`;
const target =
  "CREATE TABLE d (id UInt32, h String) ENGINE = MergeTree ORDER BY id";
const view = (value = hmac()) =>
  `CREATE VIEW v AS SELECT id, ${value} AS h FROM t`;
const writes = (value = hmac()) =>
  `CREATE MATERIALIZED VIEW m TO d AS SELECT id, ${value} AS h FROM t`;
const loose = ["--allow-destructive", "--preserve-history"];

const project = Effect.gen(function* () {
  const p = yield* emptyProject;
  yield* p.fs.remove(join(p.dir, "schema"), { recursive: true });
  const run = (...statements: string[]) =>
    Effect.forEach(statements, p.command);
  return {
    ...p,
    run,
    // No project file, and nothing in the history.
    state: Effect.gen(function* () {
      const files = yield* p.fs.readDirectory(p.dir, { recursive: true });
      return {
        files: files.filter((file) => !file.startsWith(".clickbox")).sort(),
        history: yield* p
          .rows(`SELECT count() AS n FROM ${p.journal}`)
          .pipe(Effect.catch(() => Effect.succeed([]))),
        definitions: yield* p.rows(
          "SELECT name, toString(uuid), create_table_query FROM system.tables WHERE database = currentDatabase() ORDER BY name",
        ),
      };
    }),
    // Refused by name, without the key, whether or not it is confirmed.
    refused: (names: string[], args: string[]) =>
      Effect.gen(function* () {
        const { exitCode, stdout, stderr } = yield* clickbox(
          [...args, p.migrations, "--json"],
          p.url,
          p.cwd,
        );
        const error = stdout + stderr;
        expect(exitCode, error).toBe(1);
        expect(error).toContain("ClickHouse returns [HIDDEN]");
        for (const name of names) expect(error).toContain(name);
        expect(error).not.toContain(KEY);
        return error;
      }),
    // A migration has the key as the user wrote it.
    applied: Effect.fnUntraced(function* (...statements: string[]) {
      const name = yield* p.addMigration("initial", statements.join(";\n"));
      const { confirmation, token } = yield* p.exec(["migrate", "plan"]);
      yield* p.exec(["migrate", "apply", "--confirm", confirmation ?? token]);
      return name;
    }),
    // The key that each object computes with.
    computed: Effect.gen(function* () {
      yield* p.command("TRUNCATE TABLE d");
      yield* p.command("INSERT INTO t (id, s) VALUES (1, 'x')");
      const [row] = yield* p.rows(
        `SELECT (SELECT any(h) FROM t) = ${hmac().replace("s,", "'x',")} AS t, (SELECT any(h) FROM v) = ${hmac().replace("s,", "'x',")} AS v, (SELECT any(h) FROM d) = ${hmac().replace("s,", "'x',")} AS m`,
      );
      return row;
    }),
  };
});

// Every other supported version hides these too.
const showsMore = (rows: (sql: string) => Effect.Effect<unknown, unknown>) =>
  Effect.map(rows("SELECT version() AS v"), (found) =>
    /"26\.[4-7]\./.test(JSON.stringify(found)),
  );

serverTests("values that ClickHouse hides", (it) => {
  it.effect("shows them with one text, or in full on some versions", () =>
    Effect.gen(function* () {
      const { run, rows } = yield* project;
      const shown = (yield* showsMore(rows)) ? "ehij" : "";
      yield* run(
        "CREATE VIEW a (x String) AS SELECT * FROM url('http://user:PWD@127.0.0.1/x', CSV, 'x String')",
        "CREATE VIEW b (x String) AS SELECT * FROM remote('127.0.0.1', 'system', 'one', 'u', 'PWD')",
        "CREATE VIEW c AS SELECT HMAC('sha256', 'a', 'PWD') AS x",
        "CREATE VIEW d AS SELECT encrypt('aes-128-ecb', 'a', 'PWD3456789abcdef') AS x",
        "CREATE VIEW e AS SELECT sipHash64Keyed((toUInt64(1987654321098765), toUInt64(1987654321098765)), 'a') AS x",
        "CREATE TABLE f (x String) ENGINE = URL('http://user:PWD@127.0.0.1/x', CSV)",
        "CREATE TABLE g (x String) ENGINE = MySQL('127.0.0.1:3306', 'db', 't', 'u', 'PWD')",
        "CREATE DICTIONARY h (id UInt64, x String) PRIMARY KEY id SOURCE(HTTP(URL 'http://user:PWD@127.0.0.1/x' FORMAT 'TSV')) LAYOUT(FLAT()) LIFETIME(0)",
        "CREATE VIEW i AS SELECT sipHash128Keyed((toUInt64(1987654321098765), toUInt64(1987654321098765)), 'a') AS x",
        "CREATE VIEW j AS SELECT sipHash128ReferenceKeyed((toUInt64(1987654321098765), toUInt64(1987654321098765)), 'a') AS x",
      );
      const found = yield* rows(
        "SELECT name, position(create_table_query, '[HIDDEN]') > 0 AS hides, match(create_table_query, 'PWD|1987654321098765') AS shows FROM system.tables WHERE database = currentDatabase() ORDER BY name",
      );
      expect(found).toEqual(
        [..."abcdefghij"].map((name) => ({
          name,
          hides: shown.includes(name) ? 0 : 1,
          shows: shown.includes(name) ? 1 : 0,
        })),
      );
    }),
  );

  it.effect("never writes or prints the password of a dictionary", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.run(
        "CREATE DICTIONARY h (id UInt64, x String) PRIMARY KEY id SOURCE(HTTP(URL 'http://user:PWD@127.0.0.1/x' FORMAT 'TSV')) LAYOUT(FLAT()) LIFETIME(0)",
      );
      const before = yield* p.state;
      for (const args of [
        ["migrate", "adopt"],
        ["schema", "pull", "--external", "--table", "h"],
      ]) {
        const { exitCode, stdout, stderr } = yield* clickbox(
          [...args, p.migrations, "--json"],
          p.url,
          p.cwd,
        );
        expect(exitCode).toBe(1);
        expect(stdout + stderr).toContain("inline credentials");
        expect(stdout + stderr).not.toContain("PWD");
        const files = yield* p.fs.readDirectory(p.dir, { recursive: true });
        for (const file of files) {
          const path = join(p.dir, file);
          if ((yield* p.fs.stat(path)).type === "File")
            expect(yield* p.fs.readFileString(path)).not.toContain("PWD");
        }
      }
      expect(yield* p.state).toEqual(before);
    }),
  );

  it.effect("an unchanged object with a key is no drift", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const keyed = (key = 1987654321098765) =>
        `toString(sipHash64Keyed((toUInt64(${key}), toUInt64(${key})), s))`;
      const values = [
        hmac(),
        keyed(),
        "hex(sipHash128Keyed((toUInt64(1987654321098765), toUInt64(1987654321098765)), s))",
        "hex(sipHash128ReferenceKeyed((toUInt64(1987654321098765), toUInt64(1987654321098765)), s))",
      ];
      yield* p.applied(
        table(values.map((v, i) => `, h${i} String DEFAULT ${v}`).join("")),
        target,
        ...values.flatMap((v, i) => [
          view(v).replace("VIEW v", `VIEW v${i}`),
          writes(v).replace("VIEW m", `VIEW m${i}`),
        ]),
      );
      // Exits with 1 if there are any.
      const changes = Effect.map(
        clickbox(["schema", "diff", p.migrations, "--json"], p.url, p.cwd),
        ({ stdout }) =>
          JSON.parse(stdout).changes as { name: string; after: string }[],
      );
      expect(yield* changes).toEqual([]);

      // Another change is still found, and then nothing takes the declared key
      // for the one on the server.
      yield* p.run(
        view(keyed(1987654321098766))
          .replace("CREATE VIEW v", "CREATE OR REPLACE VIEW v1")
          .replace("SELECT id,", "SELECT id + 1 AS id,"),
      );
      const [change, ...others] = yield* changes;
      expect([change?.name, others]).toEqual(["v1", []]);
      if (yield* showsMore(p.rows))
        expect(change!.after).toContain("1987654321098766");
      else {
        expect(change!.after).toContain("sipHash64Keyed('[HIDDEN]', s)");
        const before = yield* p.state;
        yield* p.refused(["v1"], ["schema", "accept", ...loose]);
        expect(yield* p.state).toEqual(before);
      }
      // The migration has the key, so restore can send it.
      const args = ["schema", "restore", ...loose];
      const { confirmation } = yield* p.exec(args);
      yield* p.exec([...args, "--confirm", confirmation]);
      expect(yield* changes).toEqual([]);
      yield* p.command("INSERT INTO t (id, s) VALUES (1, 'x')");
      expect(
        yield* p.rows(
          `SELECT h = ${keyed().replace(", s)", ", 'x')")} AS same FROM v1`,
        ),
      ).toEqual([{ same: 1 }]);

      // The first apply after this one compares everything again.
      yield* p.addMigration(
        "encrypted",
        "ALTER TABLE t ADD COLUMN e String DEFAULT hex(encrypt('aes-128-ecb', s, 'a-secret-key-123'))",
      );
      yield* p.exec(["migrate", "apply"]);
      yield* p.addMigration("more", "ALTER TABLE d ADD COLUMN x UInt8");
      yield* p.exec(["migrate", "apply"]);
      expect(yield* changes).toEqual([]);

      // The rest of the definition has to be the same.
      for (const [text, other] of [
        ["another argument", keyed().replace(", s)", ", 'x')")],
        ["another function", keyed().replace("64Keyed", "128Keyed")],
        ["another hidden value", `concat(${keyed()}, ${hmac()})`],
      ] as const) {
        yield* p.run(
          view(other).replace("CREATE VIEW v", "CREATE OR REPLACE VIEW v1"),
        );
        const found = yield* changes;
        expect([text, found.map((c) => c.name)]).toEqual([text, ["v1"]]);
      }
      yield* p.run(
        view(keyed()).replace("CREATE VIEW v", "CREATE OR REPLACE VIEW v1"),
      );
      expect(yield* changes).toEqual([]);
    }),
  );

  it.effect.each([
    ["request", "close"],
    ["reply", "loseResponse"],
  ] as const)("a lost %s to change only a key proves nothing", ([, fault]) =>
    Effect.gen(function* () {
      const p = yield* project;
      const keyed = (key: number) =>
        `toString(sipHash64Keyed((toUInt64(${key}), toUInt64(${key})), s))`;
      yield* p.applied(table(), target, writes(keyed(1987654321098765)));
      yield* p.addMigration(
        "key",
        `ALTER TABLE m MODIFY QUERY SELECT id, ${keyed(1987654321098766)} AS h FROM t`,
      );
      const { confirmation, token } = yield* p.exec(["migrate", "plan"]);
      const lossy = yield* proxy(p.url, {
        rules: [{ match: /^ALTER TABLE m MODIFY QUERY/, fault }],
      });
      yield* clickbox(
        ["migrate", "apply", p.migrations, "--confirm", confirmation ?? token],
        lossy.url,
        p.cwd,
      );
      const { attempt } = yield* p.exec(["migrate", "status"]);
      expect(attempt).toBeTruthy();
      yield* p.exec(
        ["migrate", "resolve", attempt],
        // Some versions show the new key.
        fault === "loseResponse" && (yield* showsMore(p.rows))
          ? undefined
          : /Cannot prove the intended change is present/,
      );
    }),
  );

  // Only the keys differ, and nobody can see that. Then something else makes
  // Clickbox write each of these views again.
  const keyedOf = (key: number) =>
    `SELECT id, toString(sipHash64Keyed((toUInt64(${key}), toUInt64(${key})), s)) AS h`;
  const reader = (key: number) => `VIEW v AS ${keyedOf(key)} FROM b`;
  const refreshes = (key: number) =>
    `CREATE MATERIALIZED VIEW r REFRESH EVERY 1 YEAR TO d EMPTY AS ${keyedOf(key)} FROM t`;
  for (const [name, statements, changes] of [
    [
      "v",
      [
        "CREATE VIEW b AS SELECT id, s FROM t",
        "CREATE " + reader(1987654321098765),
      ],
      [
        "CREATE OR REPLACE " + reader(1987654321098766),
        "CREATE OR REPLACE VIEW b AS SELECT id, s, 1 AS n FROM t",
      ],
    ],
    [
      "r",
      [refreshes(1987654321098765)],
      [
        "DROP VIEW r",
        refreshes(1987654321098766),
        "ALTER TABLE d ADD COLUMN extra String",
      ],
    ],
  ] as const)
    it.effect(`accept does not write the declared key of ${name}`, () =>
      Effect.gen(function* () {
        const p = yield* project;
        if (yield* showsMore(p.rows)) return;
        yield* p.applied(table(), target, ...statements);
        yield* p.run(...changes);
        const before = yield* p.state;
        const error = yield* p.refused([name], ["schema", "accept", ...loose]);
        expect(error).not.toContain("1987654321098765");
        expect(yield* p.state).toEqual(before);
      }),
    );

  it.effect("push shows a definition as the server does", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const keyed = (key: number) =>
        `toString(sipHash64Keyed((toUInt64(${key}), toUInt64(${key})), s))`;
      const sql = (key: number, rest = "") =>
        table(`, h String DEFAULT ${keyed(key)}${rest}`);
      yield* p.applied(sql(1987654321098765));
      yield* p.run(
        `ALTER TABLE t MODIFY COLUMN h String DEFAULT ${keyed(1987654321098766)}`,
      );
      yield* p.fs.makeDirectory(join(p.dir, "schema"));
      yield* p.file("schema/t.sql", sql(1987654321098765, ", extra String"));
      if (yield* showsMore(p.rows)) return;
      const result = yield* p.exec(["schema", "push", ...loose]);
      expect(result.sql).toEqual(["ALTER TABLE t ADD COLUMN extra String;"]);
      expect(result.changes[0].before).toContain(
        "sipHash64Keyed('[HIDDEN]', s)",
      );
      expect(result.changes[0].before).not.toContain("1987654321098765");
    }),
  );

  it.effect("a hidden key does not stop or join another change", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const keyed =
        "toString(sipHash64Keyed((toUInt64(1987654321098765), toUInt64(1987654321098765)), s))";
      const events = (rest = "") =>
        `CREATE TABLE events (id UInt64, s String, h String DEFAULT ${keyed}${rest}) ENGINE = MergeTree ORDER BY (id, ${keyed})`;
      yield* p.applied(
        events(),
        table(),
        target,
        view(keyed),
        writes(keyed),
        "CREATE VIEW w AS SELECT h FROM v",
      );
      yield* p.fs.makeDirectory(join(p.dir, "schema"));
      for (const [name, sql] of [
        ["events", events(", extra String")],
        ["t", table()],
        ["d", target],
        ["v", view(keyed)],
        ["m", writes(keyed)],
        ["w", "CREATE VIEW w AS SELECT h FROM v"],
      ] as const)
        yield* p.file(`schema/${name}.sql`, sql);
      const confirmed = Effect.fnUntraced(function* (...args: string[]) {
        const planned = yield* p.exec([...args, ...loose]);
        yield* p.exec([...args, ...loose, "--confirm", planned.confirmation]);
        return planned.sql as string[];
      });
      const add = "ALTER TABLE events ADD COLUMN extra String;";
      expect(yield* confirmed("schema", "push")).toEqual([add]);
      expect((yield* p.exec(["schema", "push", ...loose])).sql).toEqual([]);
      expect(yield* confirmed("schema", "restore")).toEqual([
        "ALTER TABLE events DROP COLUMN extra;",
      ]);
      yield* p.run(add);
      expect(yield* confirmed("schema", "accept")).toEqual([add]);
      yield* p.exec(["schema", "diff"]);
    }),
  );

  it.effect("an external table can have a hidden key", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const keyed =
        "toString(sipHash64Keyed((toUInt64(1987654321098765), toUInt64(1987654321098765)), s))";
      yield* p.run(table(`, h String DEFAULT ${keyed}`));
      yield* p.fs.makeDirectory(join(p.dir, "external"));
      yield* p.file("external/t.sql", table(`, h String DEFAULT ${keyed}`));
      yield* p.applied(view("h"));
      yield* p.exec(["schema", "diff"]);
      yield* p.run("ALTER TABLE t ADD COLUMN extra String");
      yield* p.exec(["schema", "diff"], /External schema changed/);
    }),
  );

  it.effect("a table with a hidden key can be rebuilt", () =>
    Effect.gen(function* () {
      const keyed =
        "toString(sipHash64Keyed((toUInt64(1987654321098765), toUInt64(1987654321098765)), toString(id)))";
      const definition = (order: string) =>
        `(id UInt32, day Date, v String DEFAULT ${keyed}) ENGINE = MergeTree PARTITION BY day ORDER BY ${order}`;
      const p = yield* created({
        table: "CREATE TABLE events " + definition("id"),
        sql: rebuildSql(definition("(v, id)")),
      });
      yield* p.finish();
    }),
  );

  it.effect("a new column does not send an old TTL again", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const hash = (of: string) =>
        `sipHash64Keyed((toUInt64(1987654321098765), toUInt64(1987654321098765)), ${of})`;
      const events = (name: string, h = "h", rest = "") =>
        `CREATE TABLE ${name} (id UInt64, s String, ${h} UInt64 DEFAULT ${hash("s")} TTL toDateTime(id) + INTERVAL ${hash("id")} % 2 + 9 YEAR${rest}) ENGINE = MergeTree ORDER BY id TTL toDateTime(id) + INTERVAL 1 YEAR DELETE WHERE ${hash("id")} = 1`;
      yield* p.applied(events("events"));
      yield* p.fs.makeDirectory(join(p.dir, "schema"));
      const confirmed = Effect.fnUntraced(function* (...args: string[]) {
        const planned = yield* p.exec([...args, ...loose]);
        yield* p.exec([...args, ...loose, "--confirm", planned.confirmation]);
        return planned.sql as string[];
      });
      const extra = `, extra UInt64 DEFAULT ${hash("id")}`;
      yield* p.file("schema/events.sql", events("events", "h", extra));
      expect(yield* confirmed("schema", "push")).toEqual([
        expect.stringMatching(
          /^ALTER TABLE events ADD COLUMN extra .*1987654321098765/,
        ),
      ]);
      expect(yield* confirmed("schema", "restore")).toEqual([
        "ALTER TABLE events DROP COLUMN extra;",
      ]);
      yield* p.file("schema/events.sql", events("events", "g"));
      expect(
        yield* confirmed("schema", "push", "--rename", "events.h=events.g"),
      ).toEqual(["ALTER TABLE events RENAME COLUMN h TO g;"]);
      const accept = ["schema", "accept", "--rename", "events.h=g"];
      if (!(yield* showsMore(p.rows)))
        expect(
          JSON.stringify(yield* p.exec([...accept, ...loose])),
        ).not.toContain("1987654321098765");
      expect(yield* confirmed(...accept)).toEqual([
        "ALTER TABLE events RENAME COLUMN h TO g;",
      ]);
      yield* p.run("ALTER TABLE events RENAME COLUMN g TO k");
      expect(
        yield* confirmed("schema", "restore", "--rename", "events.k=g"),
      ).toEqual(["ALTER TABLE events RENAME COLUMN k TO g;"]);
      yield* p.file("schema/events.sql", events("events_v2", "g"));
      expect(
        yield* confirmed(
          "schema",
          "push",
          "--rename-table",
          "events=events_v2",
        ),
      ).toEqual(["RENAME TABLE events TO events_v2;"]);
    }),
  );

  it.effect("adopt and pull write nothing", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.run(
        table(`, h String DEFAULT ${hmac()}`),
        target,
        view(),
        writes(),
        "CREATE VIEW w AS SELECT hex(encrypt('aes-128-ecb', s, 'a-secret-key-123')) AS h FROM t",
        `CREATE MATERIALIZED VIEW stored ENGINE = MergeTree ORDER BY id AS SELECT id, ${hmac()} AS h FROM t`,
        "CREATE TABLE expires (id UInt32, s String) ENGINE = MergeTree ORDER BY id TTL toDate(id) + toIntervalDay(length(" +
          hmac() +
          "))",
      );
      const before = yield* p.state;
      const error = yield* p.refused(
        ["t", "v", "m", "w", "stored", "expires"],
        ["migrate", "adopt"],
      );
      expect(error).toContain("--table");
      yield* p.refused(["t"], ["schema", "pull", "--external", "--table", "t"]);
      expect(yield* p.state).toEqual(before);
      // The rest can still be adopted.
      yield* p.exec(["migrate", "adopt", "--table", "d"]);
      yield* p.exec(["migrate", "adopt", "--apply"]);
      expect((yield* p.exec(["schema", "diff"])).changes).toEqual([]);
    }),
  );

  it.effect("a baseline from an earlier version is not recorded", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.run(table(), view("s"));
      yield* p.exec(["migrate", "adopt"]);
      const [baseline] = (yield* p.state).files.filter((file) =>
        file.endsWith("migration.sql"),
      );
      const path = join(p.dir, baseline!);
      yield* p.run(view().replace("CREATE", "CREATE OR REPLACE"));
      yield* p.fs.writeFileString(
        path,
        (yield* p.fs.readFileString(path)).replace(
          "s AS h",
          hmac("[HIDDEN]") + " AS h",
        ),
      );
      const before = yield* p.state;
      yield* p.refused(["v"], ["migrate", "adopt", "--apply"]);
      expect(yield* p.state).toEqual(before);
    }),
  );

  it.effect("accept records nothing", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.applied(table(), target, view("s"), writes("s"));
      for (const [name, change, undo] of [
        [
          "t",
          `ALTER TABLE t ADD COLUMN h String DEFAULT ${hmac()}`,
          "ALTER TABLE t DROP COLUMN h",
        ],
        [
          "v",
          view().replace("CREATE", "CREATE OR REPLACE"),
          view("s").replace("CREATE", "CREATE OR REPLACE"),
        ],
        [
          "m",
          `ALTER TABLE m MODIFY QUERY SELECT id, ${hmac()} AS h FROM t`,
          "ALTER TABLE m MODIFY QUERY SELECT id, s AS h FROM t",
        ],
      ] as const) {
        yield* p.run(change);
        const before = yield* p.state;
        yield* p.refused([name], ["schema", "accept", ...loose]);
        expect(yield* p.state).toEqual(before);
        yield* p.run(undo);
      }
      expect((yield* p.exec(["schema", "diff"])).changes).toEqual([]);
    }),
  );

  it.effect("restore and push send nothing with the wrong key", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const all = [
        table(`, h String DEFAULT ${hmac()}`),
        target,
        view(),
        writes(),
      ];
      yield* p.applied(...all);
      yield* p.fs.makeDirectory(join(p.dir, "schema"));
      yield* p.file("schema/all.sql", all.join(";\n"));
      expect(yield* p.computed).toEqual({ t: 1, v: 1, m: 1 });
      // These objects are as they should be, so everything else still works.
      yield* p.run("ALTER TABLE t ADD COLUMN extra String");
      for (const action of ["restore", "push"]) {
        const args = ["schema", action, ...loose];
        const { sql, confirmation } = yield* p.exec(args);
        expect(sql).toEqual(["ALTER TABLE t DROP COLUMN extra;"]);
        yield* p.exec([...args, "--confirm", confirmation]);
        yield* p.run("ALTER TABLE t ADD COLUMN extra String");
      }
      yield* p.run("ALTER TABLE t DROP COLUMN extra");
      for (const [name, undo] of [
        ["v", view()],
        ["m", writes()],
      ] as const) {
        yield* p.run("DROP VIEW " + name);
        // The first half of this must not run either.
        yield* p.run("ALTER TABLE t ADD COLUMN extra String");
        const before = yield* p.state;
        for (const action of ["restore", "push"])
          yield* p.refused([name], ["schema", action, ...loose]);
        expect(yield* p.state).toEqual(before);
        yield* p.run(undo, "ALTER TABLE t DROP COLUMN extra");
      }
      expect(yield* p.computed).toEqual({ t: 1, v: 1, m: 1 });
      expect((yield* p.exec(["schema", "diff"])).changes).toEqual([]);
    }),
  );

  it.effect("check and plan warn about a migration that has one", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const text = (...args: string[]) =>
        Effect.map(
          clickbox([...args, p.migrations], p.url, p.cwd),
          ({ stdout }) => stdout,
        );
      const first = yield* p.addMigration("initial", table());
      // As an earlier version wrote it.
      yield* p.file(
        `migrations/${first}/migration.sql`,
        [table(), view(hmac("[HIDDEN]"))].join(";\n"),
      );
      const line = `Warning: ${first}/migration.sql#00000002: v: `;
      const lines = (output: string) =>
        output
          .split("\n")
          .filter((l) => l.includes("[HIDDEN]") && l.startsWith("Warning"));
      const pending = yield* p.exec(["migrate", "plan"]);
      // It needs no approval.
      expect(pending.confirmation).toBeUndefined();
      expect(pending.warnings).toHaveLength(1);
      yield* p.exec(["migrate", "apply", "--confirm", pending.token]);
      for (const args of [
        ["migrate", "check"],
        ["migrate", "plan"],
      ]) {
        const found = lines(yield* text(...args));
        expect(found).toHaveLength(1);
        expect(found[0]).toContain(line);
      }
      expect((yield* p.exec(["schema", "diff"])).changes).toEqual([]);
    }),
  );

  it.effect("the documented steps correct a wrong key", () =>
    Effect.gen(function* () {
      const page = readFileSync(
        new URL("../docs/recovery.md", import.meta.url),
        "utf8",
      );
      const section = page
        .split("\n## A key that became hidden\n")[1]!
        .split("\n## ")[0]!;
      const [find, migration, byHand, rows] = Array.from(
        section.matchAll(/```sql\n(.*?)\n```/gs),
        ([, sql]) => sql!.replace(/;$/, ""),
      );
      const p = yield* project;
      const hash = "hex(HMAC('sha256', email, '[HIDDEN]')) AS email_hash";
      const first = yield* p.addMigration("initial", "SELECT 1");
      yield* p.file(
        `migrations/${first}/migration.sql`,
        [
          "CREATE TABLE users (id UInt32, email String, created Date, email_hash String DEFAULT hex(HMAC('sha256', email, '[HIDDEN]'))) ENGINE = MergeTree ORDER BY id TTL created + INTERVAL 30 DAY DELETE WHERE email_hash = hex(HMAC('sha256', 'test@example.com', '[HIDDEN]'))",
          "CREATE TABLE hashes (id UInt32, email_hash String) ENGINE = MergeTree ORDER BY id",
          `CREATE VIEW hashed_users AS SELECT id, ${hash} FROM users`,
          `CREATE MATERIALIZED VIEW write_hashes TO hashes AS SELECT id, ${hash} FROM users`,
        ].join(";\n"),
      );
      const { token, confirmation } = yield* p.exec(["migrate", "plan"]);
      yield* p.exec(["migrate", "apply", "--confirm", confirmation ?? token]);
      const insert = (id: number) =>
        p.command(
          `INSERT INTO users (id, email, created) VALUES (${id}, 'a@example.com', '2100-01-01')`,
        );
      const wrong = Effect.map(p.rows(find!), ([row]) =>
        Number(Object.values(row as object)[0]),
      );
      yield* insert(1);
      expect(yield* wrong).toBe(1);

      yield* p.addMigration("fix_key", migration!);
      yield* p.exec(["migrate", "check"]);
      const plan = yield* p.exec(["migrate", "plan"]);
      yield* p.exec([
        "migrate",
        "apply",
        "--confirm",
        plan.confirmation ?? plan.token,
      ]);
      yield* p.command(byHand!);
      yield* p.command(rows! + " SETTINGS mutations_sync = 2");
      yield* insert(2);
      expect(yield* wrong).toBe(0);
      const right = "hex(HMAC('sha256', 'a@example.com', 'your-key'))";
      expect(
        yield* p.rows(
          `SELECT (SELECT groupArray(email_hash = ${right}) FROM users) AS users, (SELECT groupArray(email_hash = ${right}) FROM hashed_users) AS view, (SELECT groupArray(email_hash = ${right}) FROM hashes WHERE id = 2) AS hashes`,
        ),
      ).toEqual([{ users: [1, 1], view: [1, 1], hashes: [1] }]);
      expect((yield* p.exec(["schema", "diff"])).changes).toEqual([]);
    }),
  );
});
