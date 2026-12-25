import { expect } from "@effect/vitest";
import { Effect } from "effect";
import { join } from "node:path";
import { clickboxJson } from "./fixtures.ts";
import { proxy, type Rule } from "./proxy.ts";
import {
  baseUrl,
  connect,
  createUsers,
  emptyProject,
  fixture,
  role,
  serverTests,
} from "./server.ts";

const REPLACE = /^CREATE OR REPLACE VIEW/;
const query = "SELECT id FROM events";
const view = (clause: string, rest = "") =>
  `CREATE VIEW v ${clause && clause + " "}AS ${query}${rest}`;
const replace = (clause: string, rest = "") =>
  view(clause, rest).replace("CREATE", "CREATE OR REPLACE");
const as = (user: string) => `DEFINER = ${user} SQL SECURITY DEFINER`;
const invoker = "SQL SECURITY INVOKER";
const none = "SQL SECURITY NONE";

const admin = Effect.fnUntraced(function* (sql: string) {
  const client = yield* connect(baseUrl());
  yield* Effect.tryPromise(() => client.command({ query: sql }));
});
// events holds the rows 1 and 2. The reader may read the view v and nothing else.
const project = Effect.gen(function* () {
  const p = yield* fixture;
  yield* p.command("INSERT INTO events VALUES (1), (2)");
  const owner = yield* role(p.url, [`SELECT ON ${p.database}.events`]);
  // ClickHouse does not drop a user who runs a view. Without SYNC, it can still
  // count the view for some milliseconds.
  yield* Effect.addFinalizer(() =>
    Effect.ignore(p.command("DROP VIEW IF EXISTS v SYNC")),
  );
  const reader = yield* role(p.url, [`SELECT ON ${p.database}.v`]);
  const client = yield* connect(reader.url);
  const read = Effect.tryPromise(async () => {
    const found = await client.query({
      query: "SELECT id FROM v ORDER BY id",
      format: "JSONEachRow",
    });
    return (await found.json<{ id: number }>()).map((r) => r.id);
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed(
        /ACCESS_DENIED|Not enough privileges/.test(String(error.cause))
          ? "denied"
          : String(error.cause),
      ),
    ),
  );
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
  const migrate = Effect.fnUntraced(function* (...sql: string[]) {
    const dir = yield* p.addMigration("view", sql.join(";\n"));
    yield* apply();
    return dir;
  });
  const clean = Effect.gen(function* () {
    expect(yield* p.exec(["schema", "diff"])).toEqual({ changes: [] });
  });
  return { ...p, at, apply, migrate, clean, read, owner, reader };
});

serverTests("who runs an ordinary view", (it) => {
  it.effect.skipIf(!createUsers)(
    "lets a reader in through DEFINER and NONE, and out again",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        const { name } = p.owner;
        yield* p.migrate(view(""));
        expect(yield* p.read).toBe("denied");
        yield* p.addMigration("definer", replace(as(name)));
        const plan = yield* p.exec(["migrate", "plan"]);
        expect(plan.statements[0].warning).toContain(
          `Who runs v changes from ${invoker} to ${as(name)}. ClickHouse reads events with the rights of ${name}, who needs SELECT there`,
        );
        yield* p.exec(["migrate", "apply"], /current approval/);
        yield* p.apply();
        expect(yield* p.read).toEqual([1, 2]);
        yield* p.clean;
        // Without a word, ClickHouse would take the clause away.
        const silent = yield* p.addMigration("silent", replace(""));
        for (const command of [
          ["migrate", "check"],
          ["migrate", "plan"],
          ["migrate", "apply"],
        ])
          yield* p.exec(command, /does not say who runs the view/);
        yield* p.fs.remove(join(p.migrations, silent), { recursive: true });
        yield* p.migrate(replace(invoker));
        expect(yield* p.read).toBe("denied");
        yield* p.clean;
        yield* p.migrate("DROP VIEW v", view(none));
        yield* admin(`GRANT SELECT ON ${p.database}.v TO ${p.reader.name}`);
        expect(yield* p.read).toEqual([1, 2]);
        yield* p.clean;
      }),
  );

  it.effect.skipIf(!createUsers)(
    "names both clauses however the view is replaced",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        const clause = as(p.owner.name);
        const change = `Who runs v changes from ${invoker} to ${clause}.`;
        yield* p.migrate(view(""));
        const planned = Effect.gen(function* () {
          const { statements, confirmation } = yield* p.exec([
            "migrate",
            "plan",
          ]);
          return { text: statements.at(-1).warning, confirmation };
        });
        const attempts = [
          [[replace(clause)]],
          [["DROP VIEW v", view(clause)]],
          [["DROP VIEW v"], [view(clause)]],
        ];
        for (const migrations of attempts) {
          const names: string[] = [];
          for (const sql of migrations)
            names.push(yield* p.addMigration("change", sql.join(";\n")));
          const { text, confirmation } = yield* planned;
          expect(text).toContain(change);
          expect(confirmation).toBeTruthy();
          yield* p.exec(["migrate", "apply"], /current approval/);
          for (const name of names)
            yield* p.fs.remove(join(p.migrations, name), { recursive: true });
        }
        // The drop ran before, so nobody could read through the view any more.
        yield* p.migrate(replace(clause));
        yield* p.migrate("DROP VIEW v");
        const silent = yield* p.addMigration("silent", view(""));
        yield* p.exec(["migrate", "apply"], /does not say who runs the view/);
        yield* p.fs.remove(join(p.migrations, silent), { recursive: true });
        yield* p.addMigration("again", view(invoker));
        const later = yield* planned;
        expect(later.confirmation).toBeUndefined();
        yield* p.exec(["migrate", "apply"]);
        yield* p.clean;
      }),
  );

  it.effect.skipIf(!createUsers)(
    "stops early if the user or a grant is missing",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        const { name } = p.owner;
        const add = (clause: string) =>
          p.addMigration(
            "view",
            `CREATE TABLE first (id UInt8) ENGINE=MergeTree ORDER BY id;\n${view(clause)}`,
          );
        const remove = (dir: string) =>
          p.fs.remove(join(p.migrations, dir), { recursive: true });
        const missing = yield* add(as("cb_nobody"));
        yield* p.exec(
          ["migrate", "plan"],
          /The user cb_nobody, who has to run v, does not exist/,
        );
        yield* remove(missing);

        const account = yield* role(p.url, [
          `SELECT, SHOW, CREATE, ALTER, DROP, INSERT ON ${p.database}.*`,
          "SELECT, SHOW, CREATE TABLE, CREATE DATABASE, INSERT ON clickbox.*",
          "SELECT(name) ON system.users",
        ]);
        const deployer = p.at(account.url);
        const open = yield* add(none);
        yield* deployer(
          ["migrate", "apply"],
          /Missing grant ALLOW SQL SECURITY NONE ON \*\.\*/,
        );
        yield* remove(open);
        yield* add(as(name));
        // Another account can plan than the one that deploys.
        yield* deployer(["migrate", "plan"]);
        yield* deployer(
          ["migrate", "apply"],
          RegExp(`Missing grant SET DEFINER ON ${name}`),
        );
        expect(yield* p.rows("EXISTS TABLE first")).toEqual([{ result: 0 }]);
        // Without a look at the users, ClickHouse decides.
        yield* admin(
          `REVOKE SELECT(name) ON system.users FROM ${account.name}`,
        );
        yield* admin(`GRANT SET DEFINER ON ${name} TO ${account.name}`);
        yield* deployer(["migrate", "apply"]);
        expect(yield* p.read).toEqual([1, 2]);
        yield* p.clean;
      }),
  );

  it.effect.skipIf(!createUsers)(
    "needs a clause where the server could add another one",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        const account = yield* role(p.url, [
          `SELECT, SHOW, CREATE, ALTER, DROP, INSERT ON ${p.database}.*`,
          "SELECT, SHOW, CREATE TABLE, CREATE DATABASE, INSERT ON clickbox.*",
        ]);
        yield* admin(
          `ALTER USER ${account.name} SETTINGS default_normal_view_sql_security = 'DEFINER'`,
        );
        const deployer = p.at(account.url);
        // This server ignores the setting. Since 27.1, every account can see that.
        const client = yield* connect(account.url);
        const sees = yield* Effect.tryPromise(() =>
          client.command({
            query: "SELECT name FROM system.server_settings FORMAT Null",
          }),
        ).pipe(
          Effect.as(true),
          Effect.catch((error) =>
            /Not enough privileges/.test(String(error.cause))
              ? Effect.succeed(false)
              : Effect.fail(error),
          ),
        );
        const dir = yield* p.addMigration("view", view(""));
        if (!sees)
          yield* deployer(
            ["migrate", "apply"],
            /v does not say who runs it, and this account has default_normal_view_sql_security = DEFINER.* Write SQL SECURITY INVOKER/,
          );
        yield* p.fs.remove(join(p.migrations, dir), { recursive: true });
        yield* p.addMigration("view", view(invoker));
        yield* deployer(["migrate", "apply"]);
        yield* p.clean;
        yield* p.addMigration("other", "CREATE VIEW definer AS SELECT 1 AS x");
        if (!sees)
          yield* deployer(
            ["migrate", "apply"],
            /definer does not say who runs it/,
          );
        yield* admin(
          `GRANT SELECT ON system.server_settings TO ${account.name}`,
        );
        yield* deployer(["migrate", "apply"]);
        yield* p.clean;
      }),
  );

  // Such as a setting of the server.
  it.effect.skipIf(!createUsers)(
    "notices that the server stored another clause",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        yield* p.addMigration(
          "view",
          view("") + ";\nCREATE VIEW x_later AS SELECT 1 AS x",
        );
        const rules: Rule[] = [
          {
            match: /^CREATE VIEW v/,
            fault: { rewrite: (body) => body.replace(" AS ", ` ${none} AS `) },
          },
        ];
        const server = yield* proxy(p.url, { rules });
        yield* p.apply(
          server.url,
          /ClickHouse created v with SQL SECURITY NONE instead of SQL SECURITY INVOKER.* No later statement was sent/,
        );
        expect(yield* p.rows("EXISTS VIEW x_later")).toEqual([{ result: 0 }]);
        // Restore creates both again, and stops in the same way.
        yield* p.command(replace(""));
        yield* p.apply();
        yield* p.command("DROP VIEW v");
        yield* p.command("DROP VIEW x_later");
        const { confirmation } = yield* p.exec(["schema", "restore"]);
        yield* p.at(server.url)(
          ["schema", "restore", "--confirm", confirmation],
          /ClickHouse created v with SQL SECURITY NONE instead of SQL SECURITY INVOKER.* Of 2 statements, the first 1 ran\./,
        );
        expect(yield* p.rows("EXISTS VIEW x_later")).toEqual([{ result: 0 }]);
      }),
  );

  it.effect.skipIf(!createUsers)(
    "reports, restores, pushes and accepts a changed clause",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        const clause = as(p.owner.name);
        yield* p.migrate(view(clause));
        yield* p.file("schema/v.sql", view(clause) + ";");
        const drift = p.command(replace(""));
        const note = `Who runs v changes from ${invoker} to ${clause}.`;
        yield* drift;
        yield* p.exec(
          ["schema", "diff"],
          RegExp(`"runs":{"from":"${clause}","to":"${invoker}"}`),
        );
        yield* p.addMigration("other", "CREATE VIEW other AS SELECT 1 AS x");
        yield* p.exec(
          ["migrate", "plan"],
          RegExp(`Managed schema drift.*Who runs v changed from ${clause} to`),
        );
        yield* p.fs.remove(
          join(
            p.migrations,
            (yield* p.fs.readDirectory(p.migrations)).find((n) =>
              n.endsWith("_other"),
            )!,
          ),
          { recursive: true },
        );
        for (const action of ["restore", "push"]) {
          yield* drift;
          const plan = yield* p.exec(["schema", action]);
          expect(plan.risks.join("\n")).toContain(note);
          expect(plan.sql.at(-1)).toContain(clause);
          yield* p.exec(["schema", action, "--confirm", plan.confirmation]);
          yield* p.clean;
        }
        // Another change of the clause needs another approval.
        yield* drift;
        const stale = yield* p.exec(["schema", "accept"]);
        expect(stale.risks.join("\n")).toContain(
          `Who runs v changes from ${clause} to ${invoker}.`,
        );
        yield* p.command(replace(none));
        yield* p.exec(
          ["schema", "accept", "--confirm", stale.confirmation],
          /Stale approval/,
        );
        yield* drift;
        const plan = yield* p.exec(["schema", "accept"]);
        expect(plan.sql).toEqual([
          expect.stringMatching(
            /^CREATE OR REPLACE VIEW v .*SQL SECURITY INVOKER AS/,
          ),
        ]);
        yield* p.exec(["schema", "accept", "--confirm", plan.confirmation]);
        yield* p.clean;
        // schema/ still says who ran it, and push must not follow it silently.
        const back = yield* p.exec(["schema", "push"]);
        expect(back.risks.join("\n")).toContain(note);
        yield* p.command(replace(clause));
        yield* p.file("schema/v.sql", view("") + ";");
        yield* p.exec(["schema", "push"], /does not say who runs the view/);
        yield* p.command(replace(""));
        // Also if the view is gone, or was dropped by a migration.
        yield* p.migrate(replace(clause));
        yield* p.command("DROP VIEW v");
        yield* p.exec(["schema", "push"], /does not say who runs the view/);
        yield* p.command(view(clause));
        yield* p.migrate("DROP VIEW v");
        yield* p.exec(["schema", "push"], /does not say who runs the view/);
      }),
  );

  it.effect.skipIf(!createUsers)("resolves a change of only the clause", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.migrate(view(""));
      // The request got lost: the view is still the old one.
      yield* p.addMigration("definer", replace(as(p.owner.name)));
      const lost = yield* proxy(p.url, {
        rules: [{ match: REPLACE, fault: "close" }],
      });
      yield* p.apply(lost.url, /Unknown outcome/);
      const attempt = lost.requests.find((r) => REPLACE.test(r.sql))!.queryId!;
      yield* p.exec(
        ["migrate", "resolve", attempt],
        /still the view from before/,
      );
      // Another view with the same query, but not the same rights, is no proof.
      yield* p.command(replace(none));
      yield* p.exec(
        ["migrate", "resolve", attempt],
        /Cannot prove the intended change/,
      );
      yield* p.command(replace(as(p.owner.name)));
      yield* p.exec(["migrate", "resolve", attempt]);
      yield* p.clean;
      // The answer got lost: the view is the new one.
      yield* p.addMigration("invoker", replace(invoker));
      const silent = yield* proxy(p.url, {
        rules: [{ match: REPLACE, fault: "loseResponse", once: true }],
      });
      yield* p.apply(silent.url, /Unknown outcome/);
      const second = silent.sent(REPLACE)[0]!.queryId!;
      yield* p.exec(["migrate", "resolve", second]);
      expect(yield* p.read).toBe("denied");
      yield* p.clean;
    }),
  );

  it.effect.skipIf(!createUsers)(
    "keeps the clause when a table under the view changes",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        const clause = as(p.owner.name);
        yield* p.migrate(view(clause));
        yield* p.file("schema/v.sql", view(clause) + ";");
        yield* p.ddl(", n UInt8");
        const { sql } = yield* p.exec(["migrate", "generate", "column"]);
        expect(sql).toEqual(["ALTER TABLE events ADD COLUMN n UInt8;"]);
        yield* p.apply();
        yield* p.file(
          "schema/v.sql",
          view(clause).replace("SELECT id", "SELECT id, n") + ";",
        );
        yield* p.exec(["migrate", "generate", "wide"]);
        yield* p.apply();
        yield* p.ddl(", n UInt32");
        const wider = yield* p.exec([
          "migrate",
          "generate",
          "wider",
          "--allow-rewrite",
        ]);
        expect(wider.sql.at(-1)).toContain(clause);
        yield* p.apply();
        expect(yield* p.read).toEqual([1, 2]);
        yield* p.clean;
      }),
  );

  it.effect.skipIf(!createUsers)("quotes a user name, and reads it back", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const name = `cb ${crypto.randomUUID()}`;
      const user = "`" + name + "`";
      yield* admin(`CREATE USER ${user}`);
      yield* Effect.addFinalizer(() =>
        Effect.ignore(admin(`DROP USER IF EXISTS ${user}`)),
      );
      yield* admin(`GRANT SELECT ON ${p.database}.events TO ${user}`);
      yield* p.migrate(view(as(user)));
      expect(yield* p.read).toEqual([1, 2]);
      yield* p.clean;
      yield* p.command("DROP VIEW v");
    }),
  );
});

const CREATE = /^CREATE MATERIALIZED VIEW/;
const current = "DEFINER = CURRENT_USER SQL SECURITY DEFINER";
const refresh = "REFRESH EVERY 1 YEAR APPEND";
const query2 = "SELECT id FROM events WHERE id IN (SELECT id FROM users)";
const materialized = (clause: string, schedule = "") =>
  ["CREATE MATERIALIZED VIEW mv", schedule, "TO totals", clause]
    .concat(schedule && "EMPTY", "AS " + query2)
    .filter(Boolean)
    .join(" ");
// The writer may only insert into events, and the owner may do what mv needs.
const feeding = Effect.gen(function* () {
  const p = yield* project;
  yield* p.migrate(
    ...["users", "totals"].map(
      (name) =>
        `CREATE TABLE ${name} (id UInt32) ENGINE = MergeTree ORDER BY id`,
    ),
  );
  yield* p.command("INSERT INTO users VALUES (1), (2), (3)");
  const owner = yield* role(p.url, [
    `SELECT ON ${p.database}.*`,
    `INSERT ON ${p.database}.totals`,
  ]);
  const account = yield* role(p.url, [
    `SELECT, SHOW, CREATE, ALTER, DROP, INSERT ON ${p.database}.*`,
    "SELECT, SHOW, CREATE TABLE, CREATE DATABASE, INSERT ON clickbox.*",
    "SELECT(name) ON system.users",
    `SET DEFINER ON ${owner.name}`,
  ]);
  yield* Effect.addFinalizer(() =>
    Effect.ignore(p.command("DROP VIEW IF EXISTS mv SYNC")),
  );
  const writer = yield* role(p.url, [`INSERT ON ${p.database}.events`]);
  const client = yield* connect(writer.url);
  const insert = (id: number) =>
    Effect.tryPromise(() =>
      client.command({ query: `INSERT INTO events VALUES (${id})` }),
    ).pipe(
      Effect.as("stored"),
      Effect.catch((error) => Effect.succeed(String(error.cause))),
    );
  return { ...p, owner, account, writer, insert };
});

serverTests("who runs a materialized view", (it) => {
  it.effect.skipIf(!createUsers)(
    "names what a lost clause does to whoever inserts",
    () =>
      Effect.gen(function* () {
        const p = yield* feeding;
        const clause = as(p.owner.name);
        yield* p.migrate(materialized(clause));
        yield* p.clean;
        expect(yield* p.insert(1)).toBe("stored");
        yield* p.addMigration("lost", `DROP VIEW mv;\n${materialized("")}`);
        const text = `mv loses ${clause}. Whoever inserts into events then needs SELECT on events, users. Without it, their inserts fail.`;
        const plan = yield* p.exec(["migrate", "plan"]);
        expect(plan.confirmation).toBeTruthy();
        expect(plan.statements.at(-1).warning).toContain(text);
        yield* p.exec(["migrate", "apply"], RegExp(text + ".*--confirm"));
        yield* p.apply();
        yield* p.clean;
        // ClickHouse names one table at a time, and versions start with another.
        const denied = /necessary to have the grant SELECT/;
        const grant = (table: string) =>
          admin(`GRANT SELECT ON ${p.database}.${table} TO ${p.writer.name}`);
        expect(yield* p.insert(2)).toMatch(denied);
        yield* grant("users");
        expect(yield* p.insert(2)).toMatch(/SELECT\S* ON \S+\.events/);
        yield* grant("events");
        expect(yield* p.insert(2)).toBe("stored");
        yield* admin(
          `REVOKE SELECT ON ${p.database}.users FROM ${p.writer.name}`,
        );
        expect(yield* p.insert(2)).toMatch(/SELECT\S* ON \S+\.users/);
        // Also if the query reads nothing but the inserted rows.
        yield* p.migrate(
          "DROP VIEW mv",
          "CREATE MATERIALIZED VIEW mv TO totals AS SELECT id FROM events",
        );
        yield* admin(
          `REVOKE SELECT ON ${p.database}.events FROM ${p.writer.name}`,
        );
        expect(yield* p.insert(3)).toMatch(/SELECT\S* ON \S+\.events/);
      }),
  );

  for (const schedule of ["", refresh])
    it.effect.skipIf(!createUsers)(
      `lets any account deploy CURRENT_USER ${schedule}`,
      () =>
        Effect.gen(function* () {
          const p = yield* feeding;
          const deployer = p.at(p.account.url);
          yield* p.addMigration("view", materialized(current, schedule));
          // The answer got lost, and the server has the name of the account.
          const silent = yield* proxy(p.account.url, {
            rules: [{ match: CREATE, fault: "loseResponse", once: true }],
          });
          yield* p.apply(silent.url, /Unknown outcome/);
          const attempt = silent.sent(CREATE)[0]!.queryId!;
          yield* p.exec(["migrate", "resolve", attempt]);
          yield* p.clean;
          expect(yield* deployer(["schema", "diff"])).toEqual({ changes: [] });

          yield* p.migrate("DROP VIEW mv");
          yield* p.addMigration("again", materialized(current, schedule));
          yield* p.apply(p.account.url);
          yield* p.clean;
          const drift = p.command("ALTER TABLE mv MODIFY SQL SECURITY NONE");
          yield* drift;
          yield* p.exec(
            ["schema", "diff"],
            RegExp(`"runs":{"from":"the account that deploys","to":"${none}"}`),
          );
          // What restore writes still leaves it to the account.
          const restore = ["schema", "restore", "--preserve-history"];
          const plan = yield* deployer(restore);
          yield* deployer([
            ...restore,
            "--allow-destructive",
            "--confirm",
            plan.confirmation,
          ]);
          yield* p.clean;
          const [{ sql }] = (yield* p.rows(
            "SELECT create_table_query AS sql FROM system.tables WHERE database = currentDatabase() AND name = 'mv'",
          )) as [{ sql: string }];
          expect(sql).toContain(as(p.account.name));
        }),
    );

  it.effect.skipIf(!createUsers)(
    "stops early if its user or a grant is missing",
    () =>
      Effect.gen(function* () {
        const p = yield* feeding;
        const add = (clause: string) =>
          p.addMigration(
            "view",
            `CREATE TABLE first (id UInt8) ENGINE=MergeTree ORDER BY id;\n${materialized(clause)}`,
          );
        const remove = (dir: string) =>
          p.fs.remove(join(p.migrations, dir), { recursive: true });
        const missing = yield* add(as("cb_nobody"));
        yield* p.exec(
          ["migrate", "plan"],
          /The user cb_nobody, who has to run mv, does not exist/,
        );
        yield* remove(missing);
        const deployer = p.at(p.account.url);
        const open = yield* add(none);
        yield* deployer(
          ["migrate", "apply"],
          /Missing grant ALLOW SQL SECURITY NONE ON \*\.\*/,
        );
        yield* remove(open);
        yield* add(as(p.owner.name));
        yield* admin(
          `REVOKE SET DEFINER ON ${p.owner.name} FROM ${p.account.name}`,
        );
        yield* deployer(
          ["migrate", "apply"],
          RegExp(`Missing grant SET DEFINER ON ${p.owner.name}`),
        );
        expect(yield* p.rows("EXISTS TABLE first")).toEqual([{ result: 0 }]);
        yield* admin(
          `GRANT SET DEFINER ON ${p.owner.name} TO ${p.account.name}`,
        );
        // Without a look at the users, ClickHouse decides.
        yield* admin(
          `REVOKE SELECT(name) ON system.users FROM ${p.account.name}`,
        );
        yield* deployer(["migrate", "apply"]);
        yield* p.clean;
      }),
  );

  it.effect.skipIf(!createUsers)(
    "pushes a view without losing its clause, and needs none with REFRESH",
    () =>
      Effect.gen(function* () {
        const p = yield* feeding;
        for (const name of ["users", "totals"])
          yield* p.file(
            `schema/${name}.sql`,
            `CREATE TABLE ${name} (id UInt32) ENGINE = MergeTree ORDER BY id;`,
          );
        const save = (clause: string, schedule = "") =>
          p.file("schema/mv.sql", materialized(clause, schedule) + ";");
        const push = ["schema", "push", "--preserve-history"];
        // The server shows the account that created it, which nobody chose.
        yield* p.command(materialized("", refresh));
        yield* save("", refresh);
        yield* p.exec(push, /mv: Existing unmanaged object/);
        yield* p.command("DROP VIEW mv SYNC");
        yield* p.migrate(materialized("", refresh));
        expect((yield* p.exec(push)).sql).toEqual([]);
        yield* p.migrate("DROP VIEW mv", materialized(as(p.owner.name)));
        yield* save("");
        yield* p.exec(
          push,
          RegExp(`mv has ${as(p.owner.name)}, and its definition in schema/`),
        );
        yield* p.command("DROP VIEW mv SYNC");
        yield* save(as(p.owner.name));
        const plan = yield* p.exec(push);
        expect(plan.risks.join(" ")).toContain(
          `mv is created with ${as(p.owner.name)}.`,
        );
        yield* p.exec([...push, "--confirm", plan.confirmation]);
        yield* p.clean;
      }),
  );

  for (const schedule of ["", refresh])
    it.effect.skipIf(!createUsers)(
      `pushes a change from a user to the account that deploys ${schedule}`,
      () =>
        Effect.gen(function* () {
          const p = yield* feeding;
          for (const name of ["users", "totals"])
            yield* p.file(
              `schema/${name}.sql`,
              `CREATE TABLE ${name} (id UInt32) ENGINE = MergeTree ORDER BY id;`,
            );
          const user = as(p.owner.name);
          yield* p.migrate(materialized(user, schedule));
          const push = ["schema", "push", "--preserve-history"];
          // Alone, in other words, and together with another query.
          for (const [clause, rest] of [
            [current, ""],
            ["SQL SECURITY DEFINER", ""],
            [current, " AND id > 0"],
          ] as const) {
            yield* p.file(
              "schema/mv.sql",
              materialized(clause, schedule) + rest + ";",
            );
            const plan = yield* p.exec(push);
            expect(plan.sql).toEqual([
              "DROP VIEW mv;",
              expect.stringContaining("CREATE MATERIALIZED VIEW mv"),
            ]);
            expect(plan.risks.join(" ")).toContain(
              `Who runs mv changes from ${user} to the account that deploys.`,
            );
          }
          const deployer = p.at(p.account.url);
          const { confirmation } = yield* deployer(push);
          yield* deployer([
            ...push,
            "--allow-destructive",
            "--confirm",
            confirmation,
          ]);
          const [{ sql }] = (yield* p.rows(
            "SELECT create_table_query AS sql FROM system.tables WHERE database = currentDatabase() AND name = 'mv'",
          )) as [{ sql: string }];
          expect(sql).toContain(as(p.account.name));
          // The migrations still name the other user, but this is done.
          expect((yield* deployer(push)).sql).toEqual([]);

          // The other way round: the migrations leave it open, and schema/ names
          // who runs the view already, or somebody else.
          yield* p.command("DROP VIEW mv SYNC");
          yield* p.command(materialized(user, schedule));
          yield* p.migrate("DROP VIEW mv");
          yield* p.addMigration("open", materialized(current, schedule));
          yield* p.apply(p.account.url);
          for (const [name, changes] of [
            [p.account.name, false],
            [p.owner.name, true],
          ] as const) {
            yield* p.file(
              "schema/mv.sql",
              materialized(as(name), schedule) + ";",
            );
            const plan = yield* p.exec(push);
            expect(plan.sql).toHaveLength(changes ? 2 : 0);
            if (!changes) continue;
            expect(plan.risks.join(" ")).toContain(
              `Who runs mv changes from ${as(p.account.name)} to ${user}.`,
            );
            yield* p.exec([
              ...push,
              "--allow-destructive",
              "--confirm",
              plan.confirmation,
            ]);
            expect((yield* p.exec(push)).sql).toEqual([]);
          }
        }),
    );

  it.effect.skipIf(!createUsers)(
    "says before it drops a view that it cannot read who runs the new one",
    () =>
      Effect.gen(function* () {
        const p = yield* feeding;
        yield* p.migrate(materialized(""));
        for (const clause of [
          'DEFINER = "de\\x66ault" SQL SECURITY DEFINER',
          "(id) DEFINER = default SQL SECURITY DEFINER",
        ]) {
          yield* p.addMigration(
            "unread",
            `DROP VIEW mv;\n${materialized(clause)}`,
          );
          // This account has no grant for the user default.
          const deployer = p.at(p.account.url);
          const says =
            "Clickbox cannot read who runs mv, so it did not check the user's rights.";
          const plan = yield* deployer(["migrate", "plan"]);
          expect(plan.statements.at(-1).warning).toContain(says);
          yield* deployer(["migrate", "apply"], RegExp(says + ".*--confirm"));
          // Who has the grant can still apply it.
          yield* p.apply();
          yield* p.clean;
        }
      }),
  );

  it.effect.skipIf(!createUsers)(
    "keeps a baseline with a clause, and notices a user with a host",
    () =>
      Effect.gen(function* () {
        const p = yield* emptyProject;
        const user = yield* role(p.url, [`SELECT, INSERT ON ${p.database}.*`]);
        for (const name of ["events", "users", "totals"])
          yield* p.command(
            `CREATE TABLE ${name} (id UInt32) ENGINE = MergeTree ORDER BY id`,
          );
        yield* p.command(materialized(as(user.name)));
        yield* Effect.addFinalizer(() =>
          Effect.ignore(p.command("DROP VIEW IF EXISTS mv SYNC")),
        );
        yield* p.fs.remove(join(p.dir, "schema"), { recursive: true });
        const { baseline } = yield* p.exec(["migrate", "adopt"]);
        expect(
          yield* p.fs.readFileString(join(p.migrations, baseline)),
        ).toContain(as(user.name));
        yield* p.exec(["migrate", "adopt", "--apply"]);
        const clean = Effect.gen(function* () {
          expect(yield* p.exec(["schema", "diff"])).toEqual({ changes: [] });
        });
        yield* clean;

        // Later migrations can still build on it.
        yield* p.addMigration("other", "CREATE VIEW o AS SELECT 1 AS x");
        yield* p.exec(["migrate", "apply"]);
        yield* clean;
        // ClickHouse has another user beside this one, with a host in its name.
        const host = `${user.name}@'localhost'`;
        yield* admin(`CREATE USER ${host}`);
        yield* Effect.addFinalizer(() =>
          Effect.ignore(admin(`DROP USER IF EXISTS ${host}`)),
        );
        yield* p.command(`ALTER TABLE mv MODIFY ${as(host)}`);
        yield* p.exec(["schema", "diff"], /@localhost` SQL SECURITY DEFINER"}/);
        yield* p.command(`ALTER TABLE mv MODIFY ${as(user.name)}`);
        yield* clean;
      }),
  );
});
