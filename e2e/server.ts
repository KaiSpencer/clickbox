import { Effect, FileSystem, Layer } from "effect";
import { layer } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { createClient } from "@clickhouse/client";
import { Database, type DatabaseShape } from "@clickbox/core";
import { series } from "../scripts/server-series.ts";
import { apply, Migrator } from "@clickbox/migrations";
import { backfillTable, JournalName } from "@clickbox/migrations/journal";
import { createMigration } from "@clickbox/migrations/source";
import { cli, run } from "./fixtures.ts";
import { databaseName, serverUrl, userName } from "./setup.ts";
import { basename, dirname, join } from "node:path";

export const connect = (url: string) =>
  Effect.acquireRelease(
    Effect.sync(() => createClient({ url })),
    (client) => Effect.promise(() => client.close()),
  );
export { serverUrl };
export const baseUrl = () => process.env.CLICKBOX_E2E_URL ?? serverUrl;
// The Compose server defines the static cb_reader and cb_deployer accounts. An
// external server only has them when CLICKBOX_E2E_FIXTURE_USERS=1.
export const fixtureUsers =
  !process.env.CLICKBOX_E2E_URL ||
  process.env.CLICKBOX_E2E_FIXTURE_USERS === "1";
// The Compose account may create users for `role`. An external server only
// promises database administration unless CLICKBOX_E2E_CREATE_USERS=1.
export const createUsers =
  !process.env.CLICKBOX_E2E_URL ||
  process.env.CLICKBOX_E2E_CREATE_USERS === "1";
export const database = Effect.gen(function* () {
  const base = new URL(baseUrl());
  const admin = yield* connect(base.href);
  const name = databaseName();
  yield* Effect.acquireRelease(
    Effect.tryPromise(() =>
      admin.command({ query: "CREATE DATABASE " + name }),
    ),
    () =>
      Effect.promise(() =>
        admin.command({ query: "DROP DATABASE " + name + " SYNC" }),
      ),
  );
  // Keep connection settings from the base URL, such as Cloud test options.
  const target = new URL(base);
  target.pathname = "/" + name;
  const url = target.href;
  const client = yield* connect(url);
  return { client, url, name, db: Database.borrow(client) };
});

// Since 26.12 the server reports the missing INSERT privilege at table
// scope for these writes. Earlier releases include the exact column list.
export const missingInsert = Effect.fn("Fixture.missingInsert")(function* (
  rows: DatabaseShape["rows"],
  columns: string,
  table: string,
) {
  const [row] = (yield* rows("SELECT version() AS version")) as [
    { version: string },
  ];
  const release = series(row.version);
  if (!release) throw Error("Unknown ClickHouse version " + row.version);
  return (
    (release >= series("26.12")! ? "INSERT" : "INSERT(" + columns + ")") +
    " ON " +
    table
  );
});

// Creates a user with only the given grants and drops it on scope exit. Each
// grant is the text between GRANT and TO, for example "SELECT ON db.*". The
// returned URL keeps the path and parameters of `url` with the new credentials.
export const role = Effect.fn("Fixture.role")(function* (
  url: string,
  grants: ReadonlyArray<string>,
) {
  const admin = yield* connect(baseUrl());
  const name = userName();
  const password = crypto.randomUUID();
  yield* Effect.acquireRelease(
    Effect.tryPromise(() =>
      admin.command({
        query: `CREATE USER ${name} IDENTIFIED BY '${password}'`,
      }),
    ),
    () =>
      Effect.promise(() =>
        admin.command({ query: "DROP USER IF EXISTS " + name }),
      ),
  );
  for (const grant of grants)
    yield* Effect.tryPromise(() =>
      admin.command({ query: `GRANT ${grant} TO ${name}` }),
    );
  const target = new URL(url);
  target.username = name;
  target.password = password;
  return { name, password, url: target.href };
});

export const serverTests = layer(
  Layer.mergeAll(Migrator.layer, NodeServices.layer),
  { excludeTestServices: true },
);

// A journal and backfill table of its own, dropped on scope exit.
export const privateJournal = Effect.gen(function* () {
  const journal = "clickbox.j_" + crypto.randomUUID().replaceAll("-", "");
  const admin = yield* connect(baseUrl());
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      for (const table of [journal, backfillTable(journal)])
        await admin.command({
          query: "DROP TABLE IF EXISTS " + table + " SYNC",
        });
    }),
  );
  return journal;
});

const events = (columns: string) =>
  `CREATE TABLE events (id UInt32${columns}) ENGINE=MergeTree ORDER BY id`;

export type ProjectOptions = {
  // Use a private journal instead of the shared clickbox.migrations table.
  readonly privateJournal?: boolean;
};

export const emptyProjectWith = Effect.fn("Fixture.emptyProject")(function* (
  options: ProjectOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const migrations = join(dir, "migrations");
  const target = yield* database;
  const { url, db: borrowed } = target;
  // cb_deployer can create and write tables in clickbox.*, so keep it there.
  const journal = options.privateJournal
    ? yield* privateJournal
    : "clickbox.migrations";
  const backfills = backfillTable(journal);
  if (options.privateJournal) {
    // The CLI reads clickbox.config.ts from its working directory.
    yield* fs.writeFileString(
      join(dir, "clickbox.config.ts"),
      `export default { journal: ${JSON.stringify(journal)} };\n`,
    );
  }
  const db = Layer.merge(borrowed, Layer.succeed(JournalName)(journal));
  const exec = (args: string[], failure?: RegExp) =>
    run(
      ["node", cli, ...args, migrations, "--json"],
      url,
      failure,
      options.privateJournal ? dir : undefined,
    ).pipe(Effect.map((result) => result && JSON.parse(result.stdout)));
  const command = (sql: string) =>
    Effect.flatMap(Database, (d) => d.command(sql)).pipe(Effect.provide(db));
  const rows = (sql: string) =>
    Effect.flatMap(Database, (d) => d.rows(sql)).pipe(Effect.provide(db));
  const file = (path: string, sql: string) =>
    fs.writeFileString(join(dir, path), sql);
  yield* fs.makeDirectory(join(dir, "schema"));
  const addMigration = (name: string, sql: string) =>
    createMigration(migrations, name, sql + ";\n").pipe(
      Effect.map((path) => basename(dirname(path))),
    );
  const ddl = (columns: string) => file("schema/events.sql", events(columns));
  yield* ddl("");
  return {
    url,
    // The test database name, for grants and qualified names.
    database: target.name,
    db,
    migrations,
    dir,
    fs,
    exec,
    command,
    rows,
    file,
    ddl,
    addMigration,
    journal,
    backfills,
  };
});
export const emptyProject = emptyProjectWith();

export const fixtureWith = Effect.fn("Fixture.project")(function* (
  options: ProjectOptions = {},
) {
  const project = yield* emptyProjectWith(options);
  const migration = yield* project.addMigration("initial", events(""));
  yield* apply(project.migrations).pipe(Effect.provide(project.db));
  return { ...project, migration };
});
export const fixture = fixtureWith();
