import { expect } from "@effect/vitest";
import { Effect } from "effect";
import { join } from "node:path";
import { clickboxJson } from "./fixtures.ts";
import { proxy, type Rule } from "./proxy.ts";
import {
  baseUrl,
  connect,
  createUsers,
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
  // ClickHouse does not drop a user who runs a view.
  yield* Effect.addFinalizer(() =>
    Effect.ignore(p.command("DROP VIEW IF EXISTS v")),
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
        const dir = yield* p.addMigration("view", view(""));
        yield* deployer(
          ["migrate", "apply"],
          /v does not say who runs it, and this account has default_normal_view_sql_security = DEFINER.* Write SQL SECURITY INVOKER/,
        );
        yield* p.fs.remove(join(p.migrations, dir), { recursive: true });
        yield* p.addMigration("view", view(invoker));
        yield* deployer(["migrate", "apply"]);
        yield* p.clean;
        // This server ignores the setting, and now the account can see that.
        yield* p.addMigration("other", "CREATE VIEW definer AS SELECT 1 AS x");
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
