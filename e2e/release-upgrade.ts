// Continue state written by a published CLI with the packed workspace CLI, then
// run the published CLI again. Usage:
//   node release-upgrade.ts <temp>                  Pack and install the workspace CLI
//   node release-upgrade.ts <temp> '<json Target>'  Then test one release
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "@clickhouse/client";
import {
  artifactsFor,
  json,
  manifest,
  npm,
  root,
} from "../scripts/packages.ts";

type Target = {
  readonly version: string;
  // Fresh database for migrations and backfills.
  readonly url: string;
  // Fresh database holding objects created outside Clickbox, then adopted.
  readonly adopted: string;
  // Private journal, so a published layout never touches clickbox.migrations.
  readonly journal: string;
};

const [temp, input] = process.argv.slice(2) as [string, string?];
for (const key of ["CLICKBOX_URL", "CLICKBOX_E2E_URL", "NODE_OPTIONS"])
  delete process.env[key];
if (realpathSync(temp).startsWith(realpathSync(root) + "/"))
  throw Error("Expected a temporary directory outside the workspace");

// Both installs fetch third-party packages, so name the registry on failure.
const install = (dir: string, label: string) => {
  try {
    try {
      npm(dir, "install", "--prefer-offline");
    } catch (error) {
      // Cached metadata does not list versions published since it was saved.
      if (!String((error as { stderr?: unknown }).stderr).includes("ETARGET"))
        throw error;
      npm(dir, "install", "--prefer-online");
    }
  } catch (cause) {
    throw new Error(
      `Cannot install ${label} from the npm registry. The release upgrade test needs registry access or a warm npm cache.`,
      { cause },
    );
  }
};

const current = join(temp, "current");
if (!input) {
  const artifacts = artifactsFor(temp);
  mkdirSync(current);
  json(join(current, "package.json"), {
    private: true,
    devDependencies: { "clickbox-cli": artifacts["clickbox-cli"] },
  });
  install(current, "the packed workspace CLI");
}
const workspaceCli = join(current, "node_modules/.bin/clickbox");
const workspaceVersion = manifest(join(root, "packages/cli")).version;

type Result = { status: number | null; stdout: string; stderr: string };
const exec = (bin: string, cwd: string, url: string, args: string[]) => {
  const result = spawnSync(bin, args, {
    cwd,
    env: { ...process.env, CLICKBOX_URL: url },
    encoding: "utf8",
    timeout: 60000,
  });
  if (result.error) throw result.error;
  return result as Result;
};
const cliFor = (bin: string, label: string) => ({
  // Every command here must succeed.
  json: (cwd: string, url: string, ...args: string[]) => {
    const result = exec(bin, cwd, url, [...args, "--json"]);
    assert.equal(
      result.status,
      0,
      `${label} ${args.join(" ")} failed\n${result.stdout}${result.stderr}`,
    );
    return JSON.parse(result.stdout);
  },
  raw: (cwd: string, url: string, ...args: string[]) =>
    exec(bin, cwd, url, args),
});

const write = (dir: string, path: string, content: string) => {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), content);
};

if (input) {
  const target: Target = JSON.parse(input);
  const { version, url, adopted, journal } = target;
  const label = "clickbox-cli@" + version;
  console.time(label);
  const client = createClient({ url });
  const rows = async <T>(query: string) =>
    (await client.query({ query, format: "JSONEachRow" })).json<T>();
  // How often each migration statement or backfill batch started on a database.
  const starts = async (table: string, database: string) =>
    Object.fromEntries(
      (
        await rows<{ path: string; n: string }>(
          `SELECT path, toString(countIf(phase = 'started')) AS n FROM ${table} ` +
            `WHERE database_name = '${database}' GROUP BY path HAVING n != '0' ORDER BY path`,
        )
      ).map(({ path, n }) => [path, Number(n)]),
    );
  const ids = async (table: string) =>
    (await rows<{ id: number }>(`SELECT id FROM ${table} ORDER BY id`)).map(
      (row) => row.id,
    );

  // Install the published CLI from the registry, the way a user would.
  const project = join(temp, "release-" + version);
  mkdirSync(project);
  json(join(project, "package.json"), {
    private: true,
    devDependencies: { "clickbox-cli": version },
  });
  install(project, label);
  const published = cliFor(join(project, "node_modules/.bin/clickbox"), label);
  const workspace = cliFor(workspaceCli, "workspace CLI");
  assert.equal(published.raw(project, url, "--version").stdout.trim(), version);
  assert.equal(
    workspace.raw(project, url, "--version").stdout.trim(),
    workspaceVersion,
  );

  // Project A: migrations and backfills on a fresh database.
  const app = join(project, "app");
  write(
    app,
    "clickbox.config.ts",
    `export default { journal: ${JSON.stringify(journal)} };\n`,
  );
  write(
    app,
    "migrations/.clickbox.json",
    JSON.stringify({ id: crypto.randomUUID() }),
  );
  const migration = (name: string, statements: string) =>
    write(app, `migrations/${name}/migration.sql`, statements + "\n");
  const events =
    "CREATE TABLE events (id UInt32) ENGINE = MergeTree ORDER BY id";
  const copies =
    "CREATE TABLE copies (id UInt32) ENGINE = MergeTree ORDER BY id";
  const mirror =
    "CREATE TABLE mirror (id UInt32) ENGINE = MergeTree ORDER BY id";
  migration("20260101000000_events", events + ";");
  migration(
    "20260101000001_seed",
    "INSERT INTO events VALUES (1), (2), (3), (4), (5), (6);",
  );
  migration("20260101000002_copies", copies + ";\n" + mirror + ";");
  for (const [table, ddl] of [
    ["events", events],
    ["copies", copies],
    ["mirror", mirror],
  ])
    write(app, `schema/${table}.sql`, ddl + "\n");
  // Three batches of two IDs, and one job that finishes in two batches.
  const job = (name: string, destination: string, batchSize: number) => {
    write(
      app,
      `backfills/${name}/backfill.json`,
      JSON.stringify({
        source: "events",
        destination,
        from: 1,
        to: 7,
        batchSize,
        requires: "20260101000002_copies",
      }),
    );
    write(
      app,
      `backfills/${name}/backfill.sql`,
      `INSERT INTO ${destination} SELECT id FROM events WHERE id >= {from:UInt64} AND id < {to:UInt64}\n`,
    );
    write(
      app,
      `backfills/${name}/verify.sql`,
      `SELECT arraySort(groupArray(id)) = [1,2,3,4,5,6] AS ok FROM ${destination} WHERE id >= {from:UInt64} AND id < {to:UInt64}\n`,
    );
  };
  job("paused", "copies", 2);
  job("finished", "mirror", 3);

  const applied = published.json(app, url, "migrate", "apply").applied;
  assert.equal(applied.length, 4);
  // 0.1.0 has `backfill run --batches N`, which leaves the job paused.
  assert.deepEqual(
    published.json(
      app,
      url,
      "backfill",
      "run",
      "paused",
      "--ingestion-paused",
      "--batches",
      "1",
    ),
    { name: "paused", total: 3, completed: 1, state: "paused" },
  );
  assert.deepEqual(
    published.json(
      app,
      url,
      "backfill",
      "run",
      "finished",
      "--ingestion-paused",
    ),
    { name: "finished", total: 2, completed: 2, state: "verified" },
  );
  const oldStatus = published.json(app, url, "migrate", "status");
  assert.equal(oldStatus.pending, 0);

  // Project B: adopt objects that existed before Clickbox.
  const adoptedClient = createClient({ url: adopted });
  for (const query of [
    "CREATE TABLE orders (id UInt64, total UInt32) ENGINE = MergeTree ORDER BY id",
    "CREATE TABLE daily (id UInt64, n UInt64) ENGINE = MergeTree ORDER BY id",
    "CREATE MATERIALIZED VIEW daily_mv TO daily AS SELECT id, count() AS n FROM orders GROUP BY id",
  ])
    await adoptedClient.command({ query });
  await adoptedClient.close();
  const legacy = join(project, "adopted");
  write(
    legacy,
    "clickbox.config.ts",
    `export default { journal: ${JSON.stringify(journal)} };\n`,
  );
  const exported = published.json(legacy, adopted, "migrate", "adopt");
  assert.deepEqual([...exported.objects].sort(), [
    "daily",
    "daily_mv",
    "orders",
  ]);
  assert.equal(exported.recorded, false);
  assert.equal(
    published.json(legacy, adopted, "migrate", "adopt", "--apply").recorded,
    true,
  );
  const adoptedStatus = published.json(legacy, adopted, "migrate", "status");
  assert.deepEqual([adoptedStatus.applied, adoptedStatus.pending], [3, 0]);

  const adoptedDb = new URL(adopted).pathname.slice(1);
  const database = new URL(url).pathname.slice(1);
  const before = await starts(journal, database);
  const backfills = journal + "_backfills";
  const batchesBefore = await starts(backfills, database);
  assert.deepEqual(await ids("copies"), [1, 2]);

  // Old to new: the workspace CLI continues the same project and database.
  const status = workspace.json(app, url, "migrate", "status");
  assert.deepEqual(
    status.statements,
    oldStatus.statements,
    "workspace CLI reports different applied migrations",
  );
  assert.deepEqual([status.applied, status.pending], [4, 0]);
  assert.deepEqual(workspace.json(app, url, "migrate", "plan").statements, []);
  assert.deepEqual(workspace.json(app, url, "schema", "diff").changes, []);
  migration(
    "20260101000003_notes",
    "CREATE TABLE notes (id UInt32) ENGINE = MergeTree ORDER BY id;",
  );
  write(
    app,
    "schema/notes.sql",
    "CREATE TABLE notes (id UInt32) ENGINE = MergeTree ORDER BY id\n",
  );
  assert.deepEqual(workspace.json(app, url, "migrate", "apply").applied, [
    "20260101000003_notes/migration.sql",
  ]);
  assert.deepEqual(workspace.json(app, url, "schema", "diff").changes, []);

  const adoptedNow = workspace.json(legacy, adopted, "migrate", "status");
  assert.deepEqual(adoptedNow.statements, adoptedStatus.statements);
  assert.equal(adoptedNow.pending, 0);
  // Verifying again checks the live objects and records nothing new.
  assert.equal(
    workspace.json(legacy, adopted, "migrate", "adopt", "--apply").recorded,
    true,
  );
  assert.deepEqual(
    workspace.json(legacy, adopted, "schema", "diff").changes,
    [],
  );
  const adoptions = await rows<{ n: string }>(
    `SELECT toString(count()) AS n FROM ${journal} WHERE database_name = '${adoptedDb}' AND phase = 'adopted'`,
  );
  assert.deepEqual(adoptions, [{ n: "1" }]);

  assert.deepEqual(workspace.json(app, url, "backfill", "status", "paused"), {
    name: "paused",
    total: 3,
    completed: 1,
    state: "paused",
  });
  assert.deepEqual(workspace.json(app, url, "backfill", "status", "finished"), {
    name: "finished",
    total: 2,
    completed: 2,
    state: "verified",
  });
  assert.deepEqual(
    workspace.json(
      app,
      url,
      "backfill",
      "resume",
      "paused",
      "--ingestion-paused",
    ),
    { name: "paused", total: 3, completed: 3, state: "verified" },
  );
  assert.deepEqual(await ids("copies"), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(await ids("mirror"), [1, 2, 3, 4, 5, 6]);
  assert.equal(
    workspace.json(app, url, "backfill", "status", "finished").state,
    "verified",
  );
  // Only the new migration and the two remaining batches started.
  assert.deepEqual(await starts(journal, database), {
    ...before,
    "20260101000003_notes/migration.sql": 1,
  });
  assert.deepEqual(await starts(backfills, database), {
    ...batchesBefore,
    "paused/1": 1,
    "paused/2": 1,
  });

  // New to old: the published CLI must read the same state or fail with an
  // error. It must never plan or repeat applied work.
  const after = await starts(journal, database);
  const batchesAfter = await starts(backfills, database);
  const either = (
    cwd: string,
    target: string,
    args: string[],
    check: (report: any) => void,
  ) => {
    const result = published.raw(cwd, target, ...args, "--json");
    if (result.status === 0) check(JSON.parse(result.stdout));
    else
      assert.match(
        result.stdout + result.stderr,
        /\S/,
        `${label} ${args.join(" ")} failed without an error`,
      );
  };
  either(app, url, ["migrate", "status"], (report) => {
    assert.deepEqual(
      report.statements,
      status.statements.concat({
        path: "20260101000003_notes/migration.sql",
        state: "applied",
      }),
    );
    assert.equal(report.pending, 0);
  });
  either(app, url, ["migrate", "plan"], (report) =>
    assert.deepEqual(report.statements, []),
  );
  either(app, url, ["migrate", "apply"], (report) =>
    assert.deepEqual(report.applied, []),
  );
  either(app, url, ["schema", "diff"], (report) =>
    assert.deepEqual(report.changes, []),
  );
  either(legacy, adopted, ["migrate", "status"], (report) => {
    assert.deepEqual(report.statements, adoptedStatus.statements);
    assert.equal(report.pending, 0);
  });
  for (const name of ["paused", "finished"]) {
    either(app, url, ["backfill", "status", name], (report) =>
      assert.equal(report.state, "verified"),
    );
    either(
      app,
      url,
      ["backfill", "run", name, "--ingestion-paused"],
      (report) => assert.equal(report.state, "verified"),
    );
  }
  assert.deepEqual(await starts(journal, database), after);
  assert.deepEqual(await starts(backfills, database), batchesAfter);
  assert.deepEqual(await ids("copies"), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(await ids("mirror"), [1, 2, 3, 4, 5, 6]);
  await client.close();
  console.timeEnd(label);
}
