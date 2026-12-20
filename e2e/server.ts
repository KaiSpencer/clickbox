import { Effect, FileSystem, Layer } from "effect";
import { layer } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { createClient } from "@clickhouse/client";
import { Database } from "@clickbox/core";
import { apply, Migrator } from "@clickbox/migrations";
import { createMigration } from "@clickbox/migrations/source";
import { run } from "./fixtures.ts";
import { basename, dirname, join } from "node:path";

export const connect = (url: string) =>
  Effect.acquireRelease(
    Effect.sync(() => createClient({ url })),
    (client) => Effect.promise(() => client.close()),
  );
export const database = Effect.gen(function* () {
  const base = new URL(
    process.env.CLICKBOX_E2E_URL ?? "http://default:clickbox@127.0.0.1:18123",
  );
  const admin = yield* connect(base.href);
  const name = "cb_" + crypto.randomUUID().replaceAll("-", "");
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
  return { client, url, db: Database.borrow(client) };
});

export const serverTests = layer(
  Layer.mergeAll(Migrator.layer, NodeServices.layer),
  { excludeTestServices: true },
);

const events = (columns: string) =>
  `CREATE TABLE events (id UInt32${columns}) ENGINE=MergeTree ORDER BY id`;

export const emptyProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const migrations = join(dir, "migrations");
  const { url, db } = yield* database;
  const exec = (args: string[], failure?: RegExp) =>
    run(
      ["node", "../packages/cli/dist/index.js", ...args, migrations, "--json"],
      url,
      failure,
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
  };
});

export const fixture = Effect.gen(function* () {
  const project = yield* emptyProject;
  const migration = yield* project.addMigration("initial", events(""));
  yield* apply(project.migrations).pipe(Effect.provide(project.db));
  return { ...project, migration };
});
