// What one Clickbox version leaves on a server and in a project, and what the
// next version must do with it. The saved examples and the release test share
// these steps, so both check the same promises.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import type { ClickHouseClient } from "@clickhouse/client";
import { backfillTable } from "@clickbox/migrations/journal";
import { databaseName } from "../setup.ts";

export type Target = {
  // Connects to any database on the server.
  readonly client: ClickHouseClient;
  // Empty databases: one for migrations and backfills, and one to adopt.
  readonly app: { readonly name: string; readonly url: string };
  readonly adopted: { readonly name: string; readonly url: string };
  // A private journal, so an old format never touches clickbox.migrations.
  readonly journal: string;
  // An empty directory outside the repository.
  readonly dir: string;
};

export const createTarget = async (
  client: ClickHouseClient,
  server: string,
  dir: string,
): Promise<Target> => {
  const [app, adopted] = [databaseName(), databaseName()].map((name) => {
    const url = new URL(server);
    url.pathname = name;
    return { name, url: url.href };
  }) as [Target["app"], Target["adopted"]];
  for (const { name } of [app, adopted])
    await client.command({ query: "CREATE DATABASE " + name });
  const journal = "clickbox.j_" + crypto.randomUUID().replaceAll("-", "");
  return { client, app, adopted, journal, dir };
};
// SYNC frees the table UUIDs, so an example can be loaded again.
export const dropTarget = async ({ client, app, adopted, journal }: Target) => {
  for (const { name } of [app, adopted])
    await client.command({ query: `DROP DATABASE IF EXISTS ${name} SYNC` });
  for (const name of [journal, backfillTable(journal)])
    await client.command({ query: `DROP TABLE IF EXISTS ${name} SYNC` });
};

// Runs a clickbox executable. Every command must succeed.
export const runner =
  (command: readonly [string, ...string[]]) =>
  async (cwd: string, url: string, ...args: string[]) => {
    const [bin, ...first] = command;
    const { stdout } = await promisify(execFile)(
      bin,
      [...first, ...args, "--json"],
      { cwd, env: { ...process.env, CLICKBOX_URL: url }, timeout: 60_000 },
    ).catch((error: Error & { stdout?: string; stderr?: string }) => {
      throw new Error(
        `clickbox ${args.join(" ")} failed\n${error.stdout ?? ""}${error.stderr ?? error.message}`,
        { cause: error },
      );
    });
    return JSON.parse(stdout);
  };
export type Cli = ReturnType<typeof runner>;

const write = (dir: string, path: string, content: string) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), content);
};
const table = (name: string) =>
  `CREATE TABLE ${name} (id UInt32) ENGINE = MergeTree ORDER BY id`;
const steps = [
  "20260101000000_events/migration.sql",
  "20260101000001_seed/migration.sql",
  "20260101000002_copies/migration.sql#00000001",
  "20260101000002_copies/migration.sql#00000002",
  "20260101000002_copies/migration.sql#00000003",
];
const allIds = [1, 2, 3, 4, 5, 6];

// Releases before 0.6.0 have no backfills with a strategy.
export const leaveState = async (cli: Cli, target: Target, ranged: boolean) => {
  const { client, app, adopted, journal, dir } = target;
  const project = join(dir, "app");
  const config = `export default { journal: ${JSON.stringify(journal)} };\n`;
  write(project, "clickbox.config.ts", config);
  write(
    project,
    "migrations/.clickbox.json",
    JSON.stringify({ id: crypto.randomUUID() }),
  );
  for (const [name, sql] of [
    ["20260101000000_events", table("events")],
    [
      "20260101000001_seed",
      "INSERT INTO events VALUES (1), (2), (3), (4), (5), (6)",
    ],
    [
      "20260101000002_copies",
      ["copies", "mirror", "ranged"].map(table).join(";\n"),
    ],
  ])
    write(project, `migrations/${name}/migration.sql`, sql + ";\n");
  for (const name of ["events", "copies", "mirror", "ranged"])
    write(project, `schema/${name}.sql`, table(name) + "\n");
  const job = (name: string, destination: string, spec: object) => {
    const where = "WHERE id >= {from:UInt64} AND id < {to:UInt64}";
    const missing = (from: string, to: string) =>
      `NOT EXISTS (SELECT id FROM ${from} ${where} EXCEPT ALL SELECT id FROM ${to} ${where})`;
    write(
      project,
      `backfills/${name}/backfill.json`,
      JSON.stringify({
        source: "events",
        destination,
        requires: "20260101000002_copies",
        ...spec,
      }),
    );
    write(
      project,
      `backfills/${name}/backfill.sql`,
      `INSERT INTO ${destination} SELECT id FROM events ${where}\n`,
    );
    write(
      project,
      `backfills/${name}/verify.sql`,
      `SELECT ${missing("events", destination)} AND ${missing(destination, "events")} AS ok\n`,
    );
  };
  job("paused", "copies", { from: 1, to: 7, batchSize: 2 });
  job("finished", "mirror", { from: 1, to: 7, batchSize: 3 });
  if (ranged)
    job("ranged", "ranged", {
      version: 2,
      range: { column: "id", type: "UInt64", from: 1, to: 7 },
      strategy: "range",
      batchSize: 2,
    });

  await cli(project, app.url, "migrate", "apply");
  const run = (name: string, ...args: string[]) =>
    cli(
      project,
      app.url,
      "backfill",
      "run",
      name,
      "--ingestion-paused",
      ...args,
    );
  // `--batches 1` leaves a job paused after its first batch.
  await run("paused", "--batches", "1");
  await run("finished");
  if (ranged) await run("ranged", "--batches", "1");

  // Objects that existed before Clickbox.
  for (const sql of [
    "TABLE orders (id UInt64, total UInt32) ENGINE = MergeTree ORDER BY id",
    "TABLE daily (id UInt64, n UInt64) ENGINE = MergeTree ORDER BY id",
    `MATERIALIZED VIEW daily_mv TO ${adopted.name}.daily AS SELECT id, count() AS n FROM ${adopted.name}.orders GROUP BY id`,
  ])
    await client.command({
      query: "CREATE " + sql.replace(/ (?=\w+ (\(|TO))/, ` ${adopted.name}.`),
    });
  const legacy = join(dir, "adopted");
  write(legacy, "clickbox.config.ts", config);
  await cli(legacy, adopted.url, "migrate", "adopt");
  await cli(legacy, adopted.url, "migrate", "adopt", "--apply");
};

const rows = async <T>(client: ClickHouseClient, query: string) =>
  (await client.query({ query, format: "JSONEachRow" })).json<T>();

// How often each statement or batch started, and what the backfills copied.
const work = async ({ client, app, journal }: Target) => {
  const starts = async (name: string) =>
    Object.fromEntries(
      (
        await rows<{ path: string; n: number }>(
          client,
          `SELECT path, toUInt32(countIf(phase = 'started')) AS n FROM ${name} WHERE database_name = '${app.name}' GROUP BY path HAVING n > 0 ORDER BY path`,
        )
      ).map(({ path, n }) => [path, n]),
    );
  return {
    statements: await starts(journal),
    batches: await starts(backfillTable(journal)),
  };
};
const ids = async ({ client, app }: Target, name: string) =>
  (
    await rows<{ id: number }>(
      client,
      `SELECT id FROM ${app.name}.${name} ORDER BY id`,
    )
  ).map((row) => row.id);

// The next version sees the same history, repeats nothing and finishes.
export const continueState = async (
  cli: Cli,
  target: Target,
  ranged: boolean,
) => {
  const { client, app, adopted, journal, dir } = target;
  const project = join(dir, "app");
  const legacy = join(dir, "adopted");
  const on = (...args: string[]) => cli(project, app.url, ...args);
  const before = await work(target);

  const status = await on("migrate", "status");
  assert.deepEqual(
    status.statements,
    steps.map((path) => ({ path, state: "applied" })),
  );
  assert.equal(status.pending, 0);
  assert.deepEqual((await on("migrate", "plan")).statements, []);
  assert.deepEqual((await on("migrate", "apply")).applied, []);
  assert.deepEqual((await on("schema", "diff")).changes, []);
  const notes = "20260101000003_notes/migration.sql";
  write(project, "migrations/" + notes, table("notes") + ";\n");
  write(project, "schema/notes.sql", table("notes") + "\n");
  assert.deepEqual((await on("migrate", "apply")).applied, [notes]);
  assert.deepEqual((await on("schema", "diff")).changes, []);

  const paused = ranged ? ["paused", "ranged"] : ["paused"];
  for (const [name, state, completed, total] of [
    ["finished", "verified", 2, 2],
    ...paused.map((name) => [name, "paused", 1, 3] as const),
  ] as const) {
    const job = await on("backfill", "status", name);
    assert.deepEqual(
      [job.state, job.completed, job.total],
      [state, completed, total],
      name,
    );
  }
  for (const name of paused) {
    const job = await on("backfill", "resume", name, "--ingestion-paused");
    assert.equal(job.state, "verified", name);
  }
  // A finished job stays finished when it runs again.
  await on("backfill", "run", "finished", "--ingestion-paused");
  for (const name of ["copies", "mirror", ...(ranged ? ["ranged"] : [])])
    assert.deepEqual(await ids(target, name), allIds, name);

  // Only the new migration and the remaining batches started.
  const after = await work(target);
  assert.deepEqual(after.statements, { ...before.statements, [notes]: 1 });
  const started = Object.keys(after.batches).filter(
    (path) => !(path in before.batches),
  );
  assert.equal(started.length, paused.length * 2, started.join(", "));
  for (const [path, n] of Object.entries(after.batches))
    assert.equal(n, 1, path + " started more than once");

  const adoption = await cli(legacy, adopted.url, "migrate", "status");
  assert.equal(adoption.pending, 0);
  assert.equal(adoption.statements.length, 3);
  // Verifying again checks the live objects and records nothing new.
  await cli(legacy, adopted.url, "migrate", "adopt", "--apply");
  assert.deepEqual(
    (await cli(legacy, adopted.url, "schema", "diff")).changes,
    [],
  );
  assert.deepEqual(
    await rows(
      client,
      `SELECT phase FROM ${journal} WHERE database_name = '${adopted.name}'`,
    ),
    [{ phase: "adopted" }],
  );
};

export type Saved = {
  // The release or commit that wrote this state.
  readonly writtenBy: string;
  readonly ranged: boolean;
  // Project files by path. Generated caches are left out.
  readonly files: Record<string, string>;
  // Tables with their UUIDs, which the journals refer to, before their views.
  readonly objects: ReadonlyArray<{
    readonly create: string;
    readonly name: string;
    readonly rows: ReadonlyArray<unknown>;
  }>;
};

// Names differ on every run, so saved state holds placeholders.
const placeholders = ({ app, adopted, journal }: Target) =>
  [
    ["{app}", app.name],
    ["{adopted}", adopted.name],
    ["{journal}", journal],
  ] as const;

export const saveState = async (
  target: Target,
  writtenBy: string,
  ranged: boolean,
): Promise<Saved> => {
  const { client, app, adopted, journal, dir } = target;
  const files = Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
      .filter((path) => !path.includes(".clickbox/"))
      .sort()
      .map((path) => [path, readFileSync(join(dir, path), "utf8")]),
  );
  const names = await rows<{ name: string }>(
    client,
    `SELECT database || '.' || name AS name FROM system.tables WHERE database IN ('${app.name}', '${adopted.name}') ORDER BY engine = 'MaterializedView', database = '${adopted.name}', name`,
  );
  const objects = [];
  for (const name of [
    journal,
    backfillTable(journal),
    ...names.map((row) => row.name),
  ]) {
    const uuid = !name.startsWith(journal);
    const [shown] = await rows<{ statement: string }>(
      client,
      `SHOW CREATE TABLE ${name} SETTINGS show_table_uuid_in_table_create_query_if_not_nil = ${uuid ? 1 : 0}`,
    );
    objects.push({
      name,
      create: shown!.statement,
      rows: shown!.statement.startsWith("CREATE MATERIALIZED VIEW")
        ? []
        : await rows(client, `SELECT * FROM ${name} ORDER BY ALL`),
    });
  }
  let text = JSON.stringify({ writtenBy, ranged, files, objects });
  for (const [placeholder, name] of placeholders(target))
    text = text.replaceAll(name, placeholder);
  return JSON.parse(text);
};

export const loadState = async (target: Target, saved: Saved) => {
  let text = JSON.stringify(saved);
  for (const [placeholder, name] of placeholders(target))
    text = text.replaceAll(placeholder, name);
  const { files, objects }: Saved = JSON.parse(text);
  for (const [path, content] of Object.entries(files))
    write(target.dir, path, content);
  // An interrupted run can leave these UUIDs behind. Nothing else uses them.
  const uuids = text.match(/(?<= UUID ')[0-9a-f-]{36}/g)!;
  for (const { name } of await rows<{ name: string }>(
    target.client,
    `SELECT DISTINCT database AS name FROM system.tables WHERE toString(uuid) IN ('${uuids.join("','")}') AND startsWith(database, 'cb_')`,
  ))
    await target.client.command({ query: `DROP DATABASE ${name} SYNC` });
  for (const { name, create, rows } of objects) {
    await target.client.command({ query: create });
    if (rows.length)
      await target.client.insert({
        table: name,
        values: rows,
        format: "JSONEachRow",
      });
  }
};

// What a version writes, without the parts that differ on every run.
export const format = ({ files, objects }: Saved) => {
  const text = JSON.stringify({ files, objects }, (key, value) => {
    if (key === "recorded_at") return "<time>";
    if (key === "duration_ms" && value !== null) return "<duration>";
    if (typeof value !== "string") return value;
    return (
      value
        .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "<uuid>")
        .replace(/\d{14}(?=_adopt)/g, "<time>")
        // The middle part of a backfill digest is a hash of table UUIDs.
        .replace(/(?<=:)[0-9a-f]{64}(?=:)/g, "<uuids>")
    );
  }).replace(/\d{14}(?=_adopt)/g, "<time>");
  const saved: Pick<Saved, "files" | "objects"> = JSON.parse(text);
  // Rows are stored by random UUID.
  const objectsInOrder = saved.objects.map((object) => ({
    ...object,
    rows: (object.rows as Record<string, unknown>[])
      // An adoption's digest covers its directory name, which has a timestamp.
      .map((row) =>
        JSON.stringify(
          row.phase === "adopted" ? { ...row, digest: "<digest>" } : row,
        ),
      )
      .sort(),
  }));
  return { files: saved.files, objects: objectsInOrder };
};
