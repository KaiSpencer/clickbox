import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { expect } from "@effect/vitest";
import { Effect, Layer, Schedule } from "effect";
import { Database, type DatabaseShape } from "@clickbox/core";
import { apply, Migrator } from "@clickbox/migrations";
import { cli as executable, clickbox, run } from "./fixtures.ts";
import { connect, emptyProject, fixture, serverTests } from "./server.ts";

const cli =
  (migrations: string, url: string, cwd: string) =>
  (args: string[], failure?: RegExp) =>
    run(["node", executable, ...args, migrations, "--json"], url, failure, cwd);

serverTests("migration safety", (it) => {
  it.effect(
    "blocks a pending change while a view, Buffer or Merge table reads its target",
    () =>
      Effect.gen(function* () {
        const { exec, command, database: db, ddl } = yield* emptyProject;
        yield* ddl(", label String");
        yield* exec(["migrate", "generate", "initial"]);
        yield* exec(["migrate", "apply"]);
        yield* ddl("");
        yield* exec(["migrate", "generate", "remove", "--allow-destructive"]);
        const other = "cb_reader_" + crypto.randomUUID().replaceAll("-", "");
        yield* Effect.acquireRelease(command("CREATE DATABASE " + other), () =>
          Effect.ignore(command("DROP DATABASE " + other + " SYNC")),
        );
        // Readers of a similarly named table must not block the change.
        yield* command("CREATE TABLE events_archive (id UInt32) ENGINE=Memory");
        yield* command(
          "CREATE VIEW unrelated AS SELECT id FROM events_archive",
        );
        yield* command(
          `CREATE VIEW ${other}.unrelated AS SELECT id FROM ${db}.events_archive`,
        );
        const { confirmation } = yield* exec(["migrate", "plan"]);
        // A dynamic database can match events in any parallel test. Scope
        // both readers to this database while they block plan and apply.
        const buffer = "16, 10, 100, 10000, 1000000, 10000000, 100000000";
        for (const [name, sql] of [
          ["reader", "CREATE VIEW reader AS SELECT id FROM events"],
          [
            other + ".reader",
            `CREATE VIEW ${other}.reader AS SELECT e.id FROM ${db}.events_archive AS a INNER JOIN ${db}.events AS e USING (id)`,
          ],
          [
            "buffered",
            `CREATE TABLE buffered (id UInt32, label String) ENGINE=Buffer('${db}', 'events', ${buffer})`,
          ],
          [
            "merged",
            `CREATE TABLE merged (id UInt32) ENGINE=Merge('${db}', '^events$')`,
          ],
        ] as const) {
          yield* command(sql);
          const blocked = new RegExp(
            "Live dependency from \\w+\\." +
              name.split(".").at(-1) +
              " reads events",
          );
          yield* exec(["migrate", "plan"], blocked);
          yield* exec(["migrate", "apply", "--confirm", confirmation], blocked);
          yield* command("DROP TABLE " + name);
        }
        expect(
          (yield* exec(["migrate", "apply", "--confirm", confirmation]))
            .applied,
        ).toHaveLength(1);
      }),
  );

  it.effect(
    "refuses a later statement when its table was replaced after approval",
    () =>
      Effect.gen(function* () {
        const { db, migrations, addMigration, command, rows } = yield* fixture;
        yield* command("INSERT INTO events VALUES (1)");
        yield* addMigration(
          "add_note",
          "ALTER TABLE events ADD COLUMN note String",
        );
        yield* addMigration("discard", "DROP TABLE events");
        const migrator = yield* Migrator;
        const { confirmation } = yield* migrator
          .report(migrations, true)
          .pipe(Effect.provide(db));
        // Another operator swaps in a different table once the first
        // statement has run. The approval named the original.
        const swapping = Layer.effect(Database)(
          Effect.gen(function* () {
            const live = yield* Database;
            const command: DatabaseShape["command"] = (sql, ...rest) =>
              live
                .command(sql, ...rest)
                .pipe(
                  Effect.tap(() =>
                    sql.includes("ADD COLUMN note")
                      ? Effect.andThen(
                          live.command("CREATE TABLE impostor AS events"),
                          live.command("EXCHANGE TABLES events AND impostor"),
                        )
                      : Effect.void,
                  ),
                );
            return { ...live, command };
          }),
        ).pipe(Layer.provideMerge(db));
        const error = yield* Effect.flip(
          migrator
            .apply(migrations, confirmation)
            .pipe(Effect.provide(swapping)),
        );
        expect(error).toMatchObject({
          _tag: "InvalidMigration",
          reason: expect.stringContaining("events was replaced after approval"),
        });
        // The original rows survive under the name the swap gave them.
        expect(
          yield* rows(
            "SELECT (SELECT toUInt32(count()) FROM events) AS swapped, (SELECT toUInt32(count()) FROM impostor) AS original",
          ),
        ).toEqual([{ swapped: 0, original: 1 }]);
        // The refused statement was never started, so nothing is left to resolve.
        const status = yield* migrator
          .report(migrations)
          .pipe(Effect.provide(db));
        expect(status).toMatchObject({ applied: 2, pending: 1 });
        expect(status).not.toHaveProperty("blocked");
      }),
  );

  it.effect(
    "accepts a finished live widening and resolves a rewrite only after its mutation",
    () =>
      Effect.gen(function* () {
        const { url, exec, command, rows, ddl, journal } = yield* emptyProject;
        const admin = yield* connect(url);
        const settled = rows(
          "SELECT 1 FROM system.mutations WHERE database=currentDatabase() AND table='events' AND NOT is_done",
        ).pipe(
          Effect.repeat({
            until: (pending) => !pending.length,
            schedule: Schedule.spaced("50 millis"),
          }),
          Effect.timeout("20 seconds"),
        );
        yield* ddl(", n UInt8, m UInt8");
        yield* exec(["migrate", "generate", "initial"]);
        yield* exec(["migrate", "apply"]);
        yield* command("INSERT INTO events VALUES (1,255,1)");

        // Someone widens a column on the server without a migration. The
        // statement returns only when its mutation ends, so leave it open.
        yield* command("SYSTEM STOP MERGES events");
        const widening = admin.command({
          query: "ALTER TABLE events MODIFY COLUMN n UInt16",
        });
        yield* rows(
          "SELECT 1 FROM system.columns WHERE database=currentDatabase() AND table='events' AND name='n' AND type='UInt16'",
        ).pipe(
          Effect.repeat({
            until: (declared) => declared.length > 0,
            schedule: Schedule.spaced("50 millis"),
          }),
          Effect.timeout("20 seconds"),
        );
        yield* exec(["schema", "accept"], /still being rewritten/);
        yield* command("SYSTEM START MERGES events");
        yield* Effect.promise(() => widening);
        yield* settled;
        const preview = yield* exec(["schema", "accept"]);
        expect(preview.sql).toEqual([
          "ALTER TABLE events MODIFY COLUMN n UInt16;",
        ]);
        expect(
          yield* exec(["schema", "accept", "--confirm", preview.confirmation]),
        ).toMatchObject({ path: expect.stringContaining("accept_drift") });
        yield* ddl(", n UInt16, m UInt8");
        expect((yield* exec(["schema", "diff"])).changes).toEqual([]);

        // A journaled widening whose acknowledgement was lost.
        yield* ddl(", n UInt16, m UInt16");
        yield* exec(["migrate", "generate", "widen", "--allow-rewrite"]);
        const plan = yield* exec(["migrate", "plan"]);
        yield* exec(["migrate", "apply", "--confirm", plan.confirmation]);
        const [row] = yield* rows(
          "SELECT attempt FROM " +
            journal +
            " WHERE database_name=currentDatabase() AND phase='succeeded' AND endsWith(path,'_widen/migration.sql')",
        );
        const attempt = String(Object.values(row ?? {})[0]);
        yield* command(
          "ALTER TABLE " +
            journal +
            " DELETE WHERE attempt='" +
            attempt +
            "' AND phase='succeeded' SETTINGS mutations_sync=1",
        );
        yield* command("SYSTEM STOP MERGES events");
        yield* command("ALTER TABLE events UPDATE m = m WHERE 1");
        yield* exec(
          ["migrate", "resolve", attempt],
          /Cannot prove rewrite completion\. Wait for mutations on events/,
        );
        yield* command("SYSTEM START MERGES events");
        yield* settled;
        yield* exec(["migrate", "resolve", attempt]);
        expect((yield* exec(["migrate", "apply"])).applied).toEqual([]);
        expect(yield* rows("SELECT n, m FROM events")).toEqual([
          { n: 255, m: 1 },
        ]);
      }),
  );

  // The expected schema is computed once, before the first statement. The
  // target is read again afterwards, so a concurrent change is still caught.
  for (const [name, concurrent, change] of [
    [
      "an extra column",
      ["ALTER TABLE events ADD COLUMN sneaky String"],
      { name: "events", change: "changed" },
    ],
    [
      "an identical table with another UUID",
      [
        "CREATE TABLE replacement AS events",
        "EXCHANGE TABLES events AND replacement",
        "DROP TABLE replacement SYNC",
      ],
      { name: "events", change: "replaced" },
    ],
  ] as const)
    it.effect(
      "verification after apply catches " + name + " introduced while it ran",
      () =>
        Effect.gen(function* () {
          const { url, migrations, exec, addMigration, db, rows, cwd } =
            yield* emptyProject;
          yield* exec(["migrate", "generate", "initial"]);
          yield* exec(["migrate", "apply"]);
          yield* addMigration(
            "extra",
            "CREATE TABLE extra (id UInt32) ENGINE=MergeTree ORDER BY id",
          );
          const interfering = Layer.effect(Database)(
            Effect.map(Database, (target) => ({
              ...target,
              command: (...args: Parameters<typeof target.command>) =>
                target
                  .command(...args)
                  .pipe(
                    Effect.tap(() =>
                      args[0].includes("CREATE TABLE extra")
                        ? Effect.forEach(concurrent, (sql) =>
                            target.command(sql),
                          )
                        : Effect.void,
                    ),
                  ),
            })),
          ).pipe(Layer.provideMerge(db));
          const error = yield* Effect.flip(
            apply(migrations).pipe(Effect.provide(interfering)),
          );
          expect(String(error)).toContain(
            "Target verification failed after apply",
          );
          // The statement ran and stays recorded. The drift remains visible.
          expect(yield* rows("EXISTS TABLE extra")).toEqual([{ result: 1 }]);
          expect((yield* exec(["migrate", "status"])).pending).toBe(0);
          const diff = yield* clickbox(
            ["schema", "diff", migrations, "--json"],
            url,
            cwd,
          );
          expect(JSON.parse(diff.stdout).changes).toMatchObject([change]);
        }),
    );

  it.effect(
    "waits for a column rewrite that the server continues after the connection is lost",
    () =>
      Effect.gen(function* () {
        const { url, migrations, exec, command, rows, ddl, journal, cwd } =
          yield* emptyProject;
        yield* ddl(", n UInt8");
        yield* exec(["migrate", "generate", "initial"]);
        yield* exec(["migrate", "apply"]);
        yield* command("INSERT INTO events VALUES (1,255)");
        yield* ddl(", n UInt16");
        yield* exec(["migrate", "generate", "widen", "--allow-rewrite"]);
        const { confirmation } = yield* exec(["migrate", "plan"]);
        // Hold the mutation so the statement outlives its connection, as a
        // large table would behind a proxy with an idle timeout.
        yield* command("SYSTEM STOP MERGES events");
        const target = new URL(url);
        const admin = yield* connect(url);
        let dropped = 0;
        const proxy = createServer((incoming, outgoing) => {
          const chunks: Buffer[] = [];
          incoming.on("data", (chunk) => chunks.push(chunk));
          incoming.on("end", () => {
            const body = Buffer.concat(chunks);
            const rewrite = body.toString().includes("MODIFY COLUMN n UInt16");
            const send =
              target.protocol === "https:" ? httpsRequest : httpRequest;
            const upstream = send(
              {
                hostname: target.hostname,
                port: target.port,
                method: incoming.method,
                path: incoming.url,
                headers: { ...incoming.headers, host: target.host },
              },
              (response) => {
                if (rewrite) return response.resume();
                outgoing.writeHead(
                  response.statusCode ?? 500,
                  response.headers,
                );
                response.pipe(outgoing);
              },
            );
            upstream.on("error", () => outgoing.destroy());
            upstream.end(body);
            if (!rewrite) return;
            // The server has the statement. Drop the client, then let the
            // mutation finish while the CLI waits.
            setTimeout(() => {
              dropped++;
              outgoing.destroy();
            }, 300);
            setTimeout(
              () => void admin.command({ query: "SYSTEM START MERGES events" }),
              2000,
            );
          });
        });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            proxy.closeAllConnections();
            proxy.close();
          }),
        );
        proxy.listen(0, "127.0.0.1");
        yield* Effect.promise(() => once(proxy, "listening"));
        const address = proxy.address();
        if (!address || typeof address === "string")
          throw Error("No proxy port");
        const local = new URL(url);
        local.protocol = "http:";
        local.host = "127.0.0.1:" + address.port;
        const result = yield* cli(
          migrations,
          local.href,
          cwd,
        )(["migrate", "apply", "--confirm", confirmation]);
        expect(dropped).toBe(1);
        expect(result?.stderr).toContain(
          "Connection lost during the rewrite of events.n. Waiting for the server to finish it.",
        );
        expect(JSON.parse(result?.stdout ?? "{}").applied).toHaveLength(1);
        expect(
          yield* rows("SELECT n, toTypeName(n) AS type FROM events"),
        ).toEqual([{ n: 255, type: "UInt16" }]);
        expect(
          yield* rows(
            "SELECT phase FROM " +
              journal +
              " WHERE database_name=currentDatabase() AND endsWith(path,'_widen/migration.sql') ORDER BY phase",
          ),
        ).toEqual([{ phase: "started" }, { phase: "succeeded" }]);
        expect(yield* exec(["migrate", "status"])).toMatchObject({
          pending: 0,
        });
      }),
  );

  // An external target may not allow databases without table UUIDs.
  if (!process.env.CLICKBOX_E2E_URL)
    it.effect(
      "refuses a rename before any statement when the database has no table UUIDs",
      () =>
        Effect.gen(function* () {
          const { url, migrations, file, cwd } = yield* emptyProject;
          const admin = yield* connect(url);
          const name = "cb_ordinary_" + crypto.randomUUID().replaceAll("-", "");
          yield* Effect.acquireRelease(
            Effect.promise(() =>
              admin.command({
                query: "CREATE DATABASE " + name + " ENGINE=Ordinary",
                clickhouse_settings: { allow_deprecated_database_ordinary: 1 },
              }),
            ),
            () =>
              Effect.promise(() =>
                admin.command({ query: "DROP DATABASE " + name }),
              ),
          );
          const target = new URL(url);
          target.pathname = "/" + name;
          const exec = cli(migrations, target.href, cwd);
          yield* exec(["migrate", "generate", "initial"]);
          yield* exec(["migrate", "apply"]);
          // An earlier pending statement must not run when a later rename
          // cannot be verified.
          const table = (name: string) =>
            file(
              "schema/events.sql",
              `CREATE TABLE ${name} (id UInt32, label String) ENGINE=MergeTree ORDER BY id`,
            );
          yield* table("events");
          yield* exec(["migrate", "generate", "add_label"]);
          yield* table("archive");
          yield* exec([
            "migrate",
            "generate",
            "move",
            "--rename-table",
            "events=archive",
          ]);
          for (const command of ["plan", "apply"])
            yield* exec(["migrate", command], /Cannot prove table identity/);
          const response = yield* Effect.promise(() =>
            admin.query({
              query:
                "SELECT table, name FROM system.columns WHERE database={db:String} ORDER BY table, name",
              query_params: { db: name },
              format: "JSONEachRow",
            }),
          );
          // Neither the rename nor the added column ran.
          expect(yield* Effect.promise(() => response.json())).toEqual([
            { table: "events", name: "id" },
          ]);
        }),
    );
});
