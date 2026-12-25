import { execFile, spawnSync } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { createClient } from "@clickhouse/client";
import { afterAll, beforeAll, expect } from "vitest";
import { it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ConfigProvider,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Schedule,
} from "effect";
import { Database, DatabaseError, type DatabaseShape } from "@clickbox/core";
import { Migrator } from "@clickbox/migrations";
import { runJob } from "@clickbox/migrations/backfill";
import { adopt } from "@clickbox/migrations/adopt";
import { proofs, ReplicaWait } from "@clickbox/migrations/cluster";
import { JournalName } from "@clickbox/migrations/journal";
import { reconcile } from "@clickbox/migrations/reconcile";
import { parseChanges } from "@clickbox/migrations/generate";
import range from "../compatibility.json" with { type: "json" };
import { columns, untaggedColumns } from "../packages/cli/src/insights/log.ts";
import { sourceHash } from "../packages/mapper/src/source-hash.ts";
import { cli, clickbox, clickboxJson, root, run } from "./fixtures.ts";
import { held } from "./proxy.ts";

// Two servers that share one Keeper. Only `nub run test:replicas` runs this.
const image =
  process.env.CLICKBOX_REPLICAS_IMAGE ??
  "clickhouse/clickhouse-server:" +
    range.reference +
    "@" +
    range.pins[range.reference as keyof typeof range.pins].digest;
const compose = (...args: string[]) =>
  promisify(execFile)(
    "docker",
    ["compose", "-f", "replicas.compose.yaml", ...args],
    { cwd: root, env: { ...process.env, CLICKBOX_REPLICAS_IMAGE: image } },
  );
// The servers write their log to a file, so docker compose logs lacks it.
const reasons = async () => {
  const read = (command: Promise<{ stdout: string }>) =>
    command.then(({ stdout }) => stdout.trim(), String);
  const found = ["replica1", "replica2"].map(async (name) => {
    const id = await read(compose("ps", "--all", "--quiet", name));
    const state = await read(
      promisify(execFile)("docker", [
        "inspect",
        "--format",
        "{{.State.Status}} {{range .State.Health.Log}}{{.Output}}{{end}}",
        id,
      ]),
    );
    // As a tar stream, because newer images have no shell or tail.
    const log = await read(
      compose(
        "cp",
        name + ":/var/log/clickhouse-server/clickhouse-server.err.log",
        "-",
      ),
    );
    // Without the padding of the tar stream and the stack traces.
    const errors = log.split(/[\0\n]+/).filter((line) => line.includes("} <"));
    return [name, state, ...errors.slice(-30)].join("\n");
  });
  return (await Promise.all(found)).join("\n\n");
};
const servers = [
  process.env.CLICKBOX_E2E_REPLICA1_PORT || "18125",
  process.env.CLICKBOX_E2E_REPLICA2_PORT || "18126",
].map((port) => "http://default:clickbox@127.0.0.1:" + port);

beforeAll(async () => {
  await compose("down", "--volumes");
  try {
    await compose("up", "--detach", "--wait");
  } catch (error) {
    throw new Error("The servers did not start.\n" + (await reasons()), {
      cause: error,
    });
  }
});
afterAll(() => compose("down", "--volumes"));

const send = (server: 0 | 1, query: string, database = "default") =>
  Effect.tryPromise(async () => {
    const client = createClient({ url: servers[server], database });
    try {
      await client.command({ query });
    } finally {
      await client.close();
    }
  });
const count = (server: 0 | 1, table: string) =>
  Effect.tryPromise(async () => {
    const client = createClient({ url: servers[server] });
    try {
      const result = await client.query({
        query: "SELECT toUInt32(count()) AS n FROM " + table,
        format: "JSONEachRow",
      });
      return (await result.json<{ n: number }>())[0]!.n;
    } finally {
      await client.close();
    }
  });
// Creates the database on one server. Every name has its own path in Keeper.
const replica = (server: 0 | 1, name: string, shard = 1) =>
  send(
    server,
    `CREATE DATABASE ${name} ENGINE = Replicated('/clickbox/${name}', '${shard}', '{replica}')`,
  );

const waitFor = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.retry(effect, {
    schedule: Schedule.spaced("500 millis"),
    times: 20,
  });

const ranges = {
  version: 2,
  strategy: "range",
  range: { column: "id", type: "UInt64", from: 0, to: 2 },
  batchSize: 1,
};
const project = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "clickbox-" });
  const migrations = join(dir, "migrations");
  yield* fs.makeDirectory(migrations);
  yield* fs.writeFileString(
    join(migrations, ".clickbox.json"),
    JSON.stringify({ id: crypto.randomUUID() }),
  );
  const migration = (name: string, sql: string) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(join(migrations, name), { recursive: true });
      yield* fs.writeFileString(join(migrations, name, "migration.sql"), sql);
    });
  yield* migration(
    "20261201000000_initial",
    "CREATE TABLE events (id UInt64) ENGINE = MergeTree ORDER BY id;\nCREATE TABLE copies (id UInt64) ENGINE = MergeTree ORDER BY id;\nCREATE TABLE copies_ranges (id UInt64) ENGINE = MergeTree ORDER BY id;\nCREATE TABLE copies_idle_ranges (id UInt64) ENGINE = MergeTree ORDER BY id;\n",
  );
  const job = (name: string, version: object) =>
    Effect.gen(function* () {
      const to = "version" in version ? "copies_" + name : "copies";
      const path = join(dir, "backfills", name);
      yield* fs.makeDirectory(path, { recursive: true });
      const bounds = "WHERE id >= {from:UInt64} AND id < {to:UInt64}";
      for (const [file, content] of Object.entries({
        "backfill.json": JSON.stringify({
          source: "events",
          destination: to,
          ...("version" in version
            ? version
            : { from: 0, to: 2, batchSize: 1 }),
        }),
        "backfill.sql": `INSERT INTO ${to} (id) SELECT id FROM events ${bounds}`,
        "verify.sql": `SELECT count() <= 2 AS ok FROM ${to} ${bounds}`,
      }))
        yield* fs.writeFileString(join(path, file), content);
    });
  return { fs, dir, migrations, migration, job };
});

// A newer ClickHouse version adds this notice to every command.
const own = (stderr: string) =>
  stderr.replace(
    /^Clickbox: ClickHouse \S+ is outside the tested range \S+\. Continuing\.\n/m,
    "",
  );

const split = /has 2 replicas.*Nothing was changed.*#replicated-databases/;

it.effect("stops writing once a database has a second replica", () =>
  Effect.gen(function* () {
    const { migrations, migration, job, dir, fs } = yield* project;
    const at = (server: 0 | 1, args: string[], failure?: RegExp) =>
      clickboxJson([...args, migrations], servers[server] + "/app", failure);
    const text = (server: 0 | 1, args: string[]) =>
      clickbox([...args, migrations], servers[server] + "/app");

    // One replica splits nothing, so it works and warns.
    yield* replica(0, "app");
    const first = yield* text(0, ["migrate", "apply"]);
    expect(first).toMatchObject({ exitCode: 0 });
    expect(first.stderr).toMatch(/app: .*has one replica/);
    yield* send(0, "INSERT INTO app.events VALUES (0), (1)");
    // Two jobs of each version. One of them has started.
    for (const [name, version] of [
      ["copy", {}],
      ["idle", {}],
      ["ranges", ranges],
      ["idle_ranges", ranges],
    ] as const)
      yield* job(name, version);
    for (const name of ["copy", "ranges"])
      yield* at(0, [
        "backfill",
        "run",
        name,
        "--ingestion-paused",
        "--batches",
        "1",
      ]);

    yield* replica(1, "app");
    yield* send(0, "SYSTEM SYNC DATABASE REPLICA app");
    yield* send(1, "SYSTEM SYNC DATABASE REPLICA app");
    // The definitions arrive on the second server. The rows do not.
    expect(yield* count(1, "app.events")).toBe(0);

    // What only reads still works on each replica, and says why they differ.
    for (const [server, applied] of [
      [0, 4],
      [1, 0],
    ] as const) {
      const status = yield* text(server, ["migrate", "status"]);
      expect(status.exitCode).toBe(0);
      expect(status.stdout).toContain(applied + " applied");
      expect(status.stderr).toMatch(/app: .*has 2 replicas/);
    }
    for (const args of [
      ["schema", "diff"],
      ["migrate", "plan"],
      ["backfill", "status", "copy"],
      // These have started, so a pause can still reach them.
      ["backfill", "pause", "copy"],
      ["backfill", "pause", "ranges"],
    ]) {
      const result = yield* text(0, args);
      expect(result).toMatchObject({ exitCode: 0 });
      expect(result.stderr).toMatch(/has 2 replicas/);
    }
    // Nothing is pending, so there is nothing to refuse.
    const nothing = yield* text(0, ["migrate", "apply"]);
    expect(nothing).toMatchObject({ exitCode: 0, stdout: "Up to date\n" });
    expect(nothing.stderr).toMatch(/has 2 replicas/);

    const history = yield* count(0, "clickbox.migrations");
    const batches = yield* count(0, "clickbox.backfills");
    for (const action of ["run", "resume", "reverify"])
      yield* at(0, ["backfill", action, "copy", "--ingestion-paused"], split);
    for (const name of ["idle", "idle_ranges"])
      yield* at(0, ["backfill", "pause", name], split);
    for (const action of ["push", "restore", "accept"])
      yield* at(0, ["schema", action, "--confirm", "any"], split);
    yield* migration(
      "20261202000000_more",
      "CREATE TABLE more (id UInt64) ENGINE = MergeTree ORDER BY id;\n",
    );
    yield* at(0, ["migrate", "plan"]);
    yield* at(0, ["migrate", "apply"], split);
    // Without its history, this server would try to apply everything again.
    yield* at(1, ["migrate", "apply"], split);
    expect(yield* count(0, "clickbox.migrations")).toBe(history);
    expect(yield* count(0, "clickbox.backfills")).toBe(batches);
    expect(
      yield* count(0, "system.tables WHERE database = 'app' AND name = 'more'"),
    ).toBe(0);

    // Adoption of the same tables by another project.
    const other = join(dir, "other", "migrations");
    yield* fs.makeDirectory(other, { recursive: true });
    yield* clickboxJson(["migrate", "adopt", other], servers[0] + "/app");
    yield* clickboxJson(
      ["migrate", "adopt", "--apply", other],
      servers[0] + "/app",
      split,
    );
    expect(yield* count(0, "clickbox.migrations")).toBe(history);

    // Removing the other replica is a way out.
    yield* send(1, "DROP DATABASE app SYNC");
    expect((yield* at(0, ["migrate", "apply"])).applied).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// Each replica of such a view has a table of its own, with other rows.
it.effect("never drops a view with its own rows on other replicas", () =>
  Effect.gen(function* () {
    const { migrations, dir, fs } = yield* project;
    yield* fs.remove(migrations, { recursive: true });
    yield* replica(0, "kept");
    yield* send(
      0,
      "CREATE TABLE t (id UInt64) ENGINE = MergeTree ORDER BY id",
      "kept",
    );
    yield* send(
      0,
      "CREATE MATERIALIZED VIEW counts (id UInt64, n UInt64) ENGINE = SummingMergeTree ORDER BY id AS SELECT id, count() AS n FROM t GROUP BY id",
      "kept",
    );
    yield* send(0, "INSERT INTO t VALUES (1)", "kept");
    const at = (command: string, failure?: RegExp, user = "default") =>
      clickboxJson(
        [...command.split(" "), migrations],
        servers[0]!.replace("default", user) + "/kept",
        failure,
      );
    yield* at("migrate adopt");
    yield* at("migrate adopt --apply");
    yield* fs.remove(join(dir, "schema/counts.sql"));
    yield* at("migrate generate drop --drop-view counts --allow-destructive");
    const refused =
      /does not drop counts in a database with the Replicated engine\. Other replicas can hold rows.*drop the view yourself, then run migrate apply/;
    for (const command of ["migrate plan", "migrate apply"])
      yield* at(command, refused);

    // An account that cannot tell whether this is Cloud, and one that cannot
    // even see the engine of the database.
    for (const [user, table, reason] of [
      [
        "guesser",
        "table_engines",
        /If this is ClickHouse Cloud.*table_engines/,
      ],
      [
        "blind",
        "databases",
        /[Cc]annot see the engine of (this|the target) database/,
      ],
    ] as const) {
      yield* send(0, `CREATE USER ${user} IDENTIFIED BY 'clickbox'`);
      yield* send(0, `GRANT CURRENT GRANTS(ALL ON *.*) TO ${user}`);
      yield* send(
        0,
        `CREATE ROW POLICY ${user} ON system.${table} USING name NOT IN ('MergeTree', 'kept') TO ${user}`,
      );
      yield* send(
        0,
        `CREATE ROW POLICY others_${user} ON system.${table} USING 1 TO ALL EXCEPT ${user}`,
      );
      for (const command of ["migrate plan", "migrate apply"])
        yield* at(command, reason, user);
    }
    expect(yield* count(0, "kept.counts")).toBe(1);

    yield* send(0, "DROP VIEW counts SYNC", "kept");
    const { confirmation } = yield* at("migrate plan");
    const { applied } = yield* at("migrate apply --confirm " + confirmation);
    expect(applied).toHaveLength(1);
    expect((yield* at("schema diff")).changes).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("refuses a history that is split when the target is not", () =>
  Effect.gen(function* () {
    const { migrations, dir, fs } = yield* project;
    yield* send(0, "CREATE DATABASE local ENGINE = Atomic");
    yield* replica(0, "ops");
    // Rows are split between shards too.
    yield* replica(1, "ops", 2);
    yield* fs.writeFileString(
      join(dir, "clickbox.config.ts"),
      'export default { journal: "ops.migrations" };\n',
    );
    const at = (args: string[], failure?: RegExp) =>
      clickboxJson([...args, migrations], servers[0] + "/local", failure, dir);
    yield* at(
      ["migrate", "apply"],
      /ops: .*in ops\.migrations\..*has 2 replicas.*Nothing was changed/,
    );
    expect(
      yield* count(0, "system.tables WHERE database IN ('local', 'ops')"),
    ).toBe(0);
    yield* send(1, "DROP DATABASE ops SYNC");
    expect((yield* at(["migrate", "apply"])).applied).toHaveLength(4);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("checks the backfill history that a migration waits for", () =>
  Effect.gen(function* () {
    const { migrations, migration, job, dir, fs } = yield* project;
    yield* send(0, "CREATE DATABASE gated ENGINE = Atomic");
    yield* replica(0, "mixed");
    yield* replica(1, "mixed");
    // The migration history reaches both servers. The backfills do not.
    yield* send(
      0,
      "CREATE TABLE mixed.migrations (project UUID, database_name String DEFAULT currentDatabase(), path String, digest String, attempt String, phase String, recorded_at DateTime64(3) DEFAULT now64(3), checksum_version UInt8 DEFAULT 1, query_id String ALIAS attempt, duration_ms Nullable(UInt64), table_ids String) ENGINE = ReplicatedMergeTree ORDER BY (project, database_name, path, attempt)",
    );
    yield* fs.writeFileString(
      join(dir, "clickbox.config.ts"),
      'export default { journal: "mixed.migrations" };\n',
    );
    yield* job("copy", {});
    const apply = (failure?: RegExp) =>
      clickboxJson(
        ["migrate", "apply", migrations],
        servers[0] + "/gated",
        failure,
        dir,
      );
    // Without a prerequisite, only the migration history matters.
    expect((yield* apply()).applied).toHaveLength(4);
    yield* migration(
      "20261202000000_before",
      "CREATE TABLE early (id UInt64) ENGINE = MergeTree ORDER BY id;\n",
    );
    yield* migration("20261203000000_gated", "DROP TABLE events;\n");
    yield* fs.writeFileString(
      join(migrations, "20261203000000_gated", "requires.json"),
      JSON.stringify({ backfill: "copy" }),
    );
    // A plan reads that history too, so it warns about the same table.
    const plan = yield* clickbox(
      ["migrate", "plan", migrations],
      servers[0] + "/gated",
      dir,
    );
    expect(plan).toMatchObject({ exitCode: 0 });
    expect(plan.stderr).toMatch(
      /mixed: .*in mixed\.migrations_backfills\..*2 replicas/,
    );
    yield* apply(/mixed: .*in mixed\.migrations_backfills\..*2 replicas/);
    expect(
      yield* count(
        0,
        "system.tables WHERE database = 'gated' AND name = 'early'",
      ),
    ).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("names the grant that it needs to count replicas", () =>
  Effect.gen(function* () {
    const { migrations } = yield* project;
    yield* replica(0, "hidden");
    for (const sql of [
      "CREATE USER deployer IDENTIFIED BY 'clickbox'",
      "GRANT CREATE TABLE, INSERT, SELECT, SHOW ON hidden.* TO deployer",
      "GRANT CREATE DATABASE, CREATE TABLE, INSERT, SELECT ON clickbox.* TO deployer",
    ])
      yield* send(0, sql);
    const url = servers[0]!.replace("default", "deployer") + "/hidden";
    yield* clickboxJson(
      ["migrate", "apply", migrations],
      url,
      /could not count its replicas\. Grant SELECT on system\.database_replicas.*Nothing was changed/,
    );
    const status = yield* clickbox(["migrate", "status", migrations], url);
    expect(status.exitCode).toBe(0);
    expect(status.stderr).toMatch(/could not count its replicas/);
    yield* send(0, "GRANT SELECT ON system.database_replicas TO deployer");
    expect(
      (yield* clickboxJson(["migrate", "apply", migrations], url)).applied,
    ).toHaveLength(4);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("describes replicated tables, and names what does not work yet", () =>
  Effect.gen(function* () {
    const { fs, dir, job } = yield* project;
    yield* replica(0, "defined");
    yield* replica(1, "defined");
    // A project of its own in a new directory.
    const start = Effect.fnUntraced(function* (name: string) {
      const cwd = join(dir, name);
      yield* fs.makeDirectory(cwd);
      yield* clickboxJson(["migrate", "init"], undefined, undefined, cwd);
      return {
        cwd,
        at: (server: 0 | 1, args: string, failure?: RegExp) =>
          clickboxJson(
            args.split(" "),
            servers[server] + "/defined",
            failure,
            cwd,
          ),
      };
    });
    const mine = yield* start("mine");
    yield* fs.makeDirectory(join(mine.cwd, "schema"));
    const engines = {
      plain: "ReplicatedMergeTree",
      replacing: "ReplicatedReplacingMergeTree(ver, gone)",
      // Servers before 26.8 write ((n)) as (n).
      summing: "ReplicatedSummingMergeTree(n)",
      aggregating: "ReplicatedAggregatingMergeTree",
      collapsing: "ReplicatedCollapsingMergeTree(sign)",
      versioned: "ReplicatedVersionedCollapsingMergeTree(sign, ver)",
    };
    for (const [name, engine] of Object.entries(engines)) {
      const n =
        name === "aggregating"
          ? "SimpleAggregateFunction(sum, UInt64)"
          : "UInt64";
      const [ver, gone, sign] =
        name === "aggregating"
          ? ["", "", ""]
          : [", ver UInt64", ", gone UInt8", ", sign Int8"];
      yield* fs.writeFileString(
        join(mine.cwd, "schema", name + ".sql"),
        `CREATE TABLE ${name} (id UInt64, n ${n}${ver}${gone}${sign}) ENGINE = ${engine} PARTITION BY id % 4 ORDER BY id SETTINGS min_bytes_for_wide_part = 0;`,
      );
    }
    yield* fs.writeFileString(
      join(mine.cwd, "schema", "to_summing.sql"),
      "CREATE MATERIALIZED VIEW to_summing TO summing AS SELECT id, sum(n) AS n FROM plain GROUP BY id;",
    );
    const { sql } = yield* mine.at(0, "migrate generate initial");
    expect(sql).toHaveLength(7);

    const refused = /does not support replicated tables yet/;
    // The default journal is a plain one here, from the tests above.
    yield* mine.at(
      0,
      "migrate apply",
      /the migration history, and clickbox\.migrations is not replicated\. Clickbox never converts a journal\..*CREATE DATABASE clickbox_replicated ENGINE = Replicated\(.*set journal to \\?"clickbox_replicated\.migrations/,
    );
    // One replica does not make it possible either. Without any migrations,
    // schema push would create the tables itself.
    yield* replica(0, "alone");
    const pushed = yield* start("pushed");
    yield* fs.copy(join(mine.cwd, "schema"), join(pushed.cwd, "schema"));
    const plain = /clickbox\.migrations is not replicated/;
    const early = yield* clickbox(
      ["schema", "push"],
      servers[0] + "/alone",
      pushed.cwd,
    );
    expect(early, early.stderr).toMatchObject({ exitCode: 0 });
    expect(early.stderr).toMatch(/schema push --confirm would stop\. /);
    expect(early.stderr).toMatch(plain);
    yield* clickboxJson(
      ["schema", "push", "--confirm", "any"],
      servers[0] + "/alone",
      plain,
      pushed.cwd,
    );
    yield* job("copy", {});
    yield* fs.copy(join(dir, "backfills"), join(mine.cwd, "backfills"));
    yield* clickboxJson(
      ["backfill", "run", "copy", "--ingestion-paused"],
      servers[0] + "/alone",
      /This job has no .*version.* only in projects without replicated tables/,
      mine.cwd,
    );
    expect(
      yield* count(0, "system.tables WHERE database IN ('defined', 'alone')"),
    ).toBe(0);

    // Something else creates the tables. Both servers then show what Clickbox
    // expects, and the same definitions come back.
    for (const statement of sql) yield* send(0, statement, "defined");
    for (const server of [0, 1] as const) {
      const found = yield* start("adopted" + server);
      const { objects } = yield* found.at(server, "migrate adopt");
      expect(objects).toHaveLength(7);
      for (const name of Object.keys(engines)) {
        const text = yield* fs.readFileString(
          join(found.cwd, "schema", name + ".sql"),
        );
        expect(sql).toContain(text.trim());
      }
      expect((yield* found.at(server, "migrate check")).replayed).toBe(7);
      // No server shares the default journal, so a preview says what is missing.
      const missing = server
        ? /database clickbox does not exist or is hidden/
        : /clickbox\.migrations is not replicated/;
      const { exitCode, stderr } = yield* clickbox(
        ["migrate", "adopt"],
        servers[server] + "/defined",
        (yield* start("text" + server)).cwd,
      );
      expect(exitCode).toBe(0);
      expect(stderr).toMatch(missing);
      expect(own(stderr)).toMatch(
        /^Clickbox: migrate adopt --apply would stop\. /,
      );
      expect(stderr).not.toContain("plain tables");
      yield* found.at(server, "migrate adopt --apply", missing);
    }

    // A view without a TO table keeps its rows in a hidden table.
    yield* replica(0, "held");
    yield* replica(1, "held");
    const url = servers[0] + "/held";
    const columns = "(id UInt64, n UInt64)";
    const counts = (engine: string) =>
      `CREATE MATERIALIZED VIEW counts ENGINE = ${engine} ORDER BY id AS SELECT id, sum(n) AS n FROM source GROUP BY id`;
    yield* send(
      0,
      `CREATE TABLE source ${columns} ENGINE = MergeTree ORDER BY id`,
      "held",
    );
    yield* send(0, counts("ReplicatedSummingMergeTree"), "held");
    const kept = yield* start("kept");
    yield* clickboxJson(
      ["migrate", "adopt"],
      url,
      /counts: counts is a materialized view that keeps its own rows in a table with the engine ReplicatedSummingMergeTree/,
      kept.cwd,
    );
    // With a plain engine, each replica would have other rows.
    yield* send(0, "DROP VIEW counts SYNC", "held");
    yield* send(0, counts("SummingMergeTree"), "held");
    const preview = yield* clickboxJson(
      ["migrate", "adopt"],
      url,
      undefined,
      kept.cwd,
    );
    expect(preview.objects).toEqual(["source", "counts"]);
    yield* clickboxJson(
      ["migrate", "adopt", "--apply"],
      url,
      /It has 2 replicas/,
      kept.cwd,
    );

    // Someone replaces a managed table with a replicated one.
    yield* send(0, "CREATE DATABASE swapped");
    const swapped = yield* start("swapped");
    const live = (args: string, failure?: RegExp) =>
      clickboxJson(
        args.split(" "),
        servers[0] + "/swapped",
        failure,
        swapped.cwd,
      );
    const { path } = yield* live("migrate create first");
    const table = "(id UInt64) ENGINE = MergeTree ORDER BY id";
    yield* fs.writeFileString(path, `CREATE TABLE t ${table};\n`);
    yield* live("migrate apply");
    yield* send(0, "DROP TABLE swapped.t SYNC");
    yield* send(
      0,
      `CREATE TABLE swapped.t ${table.replace("MergeTree", "ReplicatedMergeTree('/swapped/t', '{replica}')")}`,
    );
    yield* live("schema accept", refused);

    // The server hides the key in this definition.
    yield* replica(0, "keyed");
    yield* send(
      0,
      "CREATE TABLE keyed.t (id UInt64, s String, h String DEFAULT hex(HMAC('sha256', s, 'a-secret-key'))) ENGINE = ReplicatedMergeTree ORDER BY id",
    );
    const keyed = yield* start("keyed");
    yield* clickboxJson(
      ["migrate", "adopt"],
      servers[0] + "/keyed",
      /^(?!.*a-secret-key).*t: ClickHouse returns \[HIDDEN\] instead of a value/s,
      keyed.cwd,
    );
    expect(yield* fs.exists(join(keyed.cwd, "schema"))).toBe(false);

    yield* send(0, "CREATE DATABASE custom");
    yield* send(
      0,
      "CREATE TABLE custom.t (id UInt64) ENGINE = ReplicatedMergeTree('/custom/t', '{replica}') ORDER BY id",
    );
    yield* clickboxJson(
      ["migrate", "adopt"],
      servers[0] + "/custom",
      /own path or replica name in Keeper/,
      (yield* start("custom")).cwd,
    );
    yield* clickboxJson(
      ["schema", "pull", "--external", "--table", "t"],
      servers[0] + "/custom",
      /an external table with its own path or replica name in Keeper, as t has/,
      (yield* start("reader")).cwd,
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

type Answer =
  | "arrives"
  | "lost"
  | "never sent"
  // The answer is lost before the other server has run the statement.
  | "early"
  | { other: string }
  | { after: Effect.Effect<void, unknown> }
  // Whether the row of the history that follows a seed gets there, or the one of
  // a batch with this phase.
  | { noted: "never sent" | "lost"; phase?: string }
  // Something else happens before the first row with this phase.
  | { first: Effect.Effect<void, unknown>; phase: string };
const inProcess =
  (url: string, wait: number, answer: Answer) =>
  <A, E, R>(command: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const real = yield* Database;
      let done = false;
      const broken = (db: DatabaseShape): DatabaseShape => ({
        ...db,
        withSettings: (more) => broken(db.withSettings!(more)),
        append: (table, row) =>
          typeof answer === "object" &&
          "first" in answer &&
          row.phase === answer.phase &&
          !done
            ? Effect.andThen(
                Effect.suspend(() => {
                  done = true;
                  return Effect.orDie(answer.first);
                }),
                db.append(table, row),
              )
            : typeof answer === "object" &&
                "noted" in answer &&
                row.phase === (answer.phase ?? "confirmed")
              ? Effect.andThen(
                  answer.noted === "lost" ? db.append(table, row) : Effect.void,
                  Effect.fail(
                    new DatabaseError({
                      operation: "append",
                      cause: new Error("socket hang up"),
                    }),
                  ),
                )
              : db.append(table, row),
        command: (sql, id, ...rest) => {
          // Only a statement that changes the schema has an ID.
          if (
            id === undefined ||
            answer === "arrives" ||
            (typeof answer === "object" &&
              ("noted" in answer || "first" in answer))
          )
            return db.command(sql, id, ...rest);
          if (typeof answer === "object" && "after" in answer)
            return Effect.tap(db.command(sql, id, ...rest), () =>
              Effect.orDie(answer.after),
            );
          const sender =
            answer === "early"
              ? db.withSettings!({
                  distributed_ddl_task_timeout: "0",
                  distributed_ddl_output_mode: "none",
                })
              : db;
          return Effect.andThen(
            answer === "never sent"
              ? Effect.void
              : Effect.exit(
                  sender.command(
                    typeof answer === "object" ? answer.other : sql,
                    id,
                    ...rest,
                  ),
                ),
            Effect.fail(
              new DatabaseError({
                operation: "command",
                cause: new Error("socket hang up"),
              }),
            ),
          );
        },
      });
      return yield* Effect.provideService(command, Database, broken(real));
    }).pipe(
      Effect.provideService(ReplicaWait, wait),
      Effect.provideService(JournalName, "shared.migrations"),
      Effect.provide(
        Database.connection(undefined, "apply").pipe(
          Layer.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({ CLICKBOX_URL: url }),
            ),
          ),
        ),
      ),
    );

// A project whose history is in the database shared, on both servers.
const shared = Effect.fnUntraced(function* (name: string, schema: string) {
  const { fs, dir, migrations, migration } = yield* project;
  yield* fs.remove(join(migrations, "20261201000000_initial"), {
    recursive: true,
  });
  yield* fs.writeFileString(
    join(dir, "clickbox.config.ts"),
    'export default { journal: "shared.migrations" };\n',
  );
  yield* migration("20261201000000_initial", schema);
  for (const server of [0, 1] as const) {
    yield* replica(server, name);
    if (name !== "applied")
      yield* send(
        server,
        "CREATE DATABASE IF NOT EXISTS shared ENGINE = Replicated('/clickbox/shared', '1', '{replica}')",
      );
  }
  const url = (server: 0 | 1, user = "default") =>
    servers[server]!.replace("default", user) + "/" + name;
  return {
    dir,
    fs,
    migration,
    url,
    at: (server: 0 | 1, args: string, failure?: RegExp, user?: string) =>
      clickboxJson(
        [...args.split(" "), migrations],
        url(server, user),
        failure,
        dir,
      ),
    text: (server: 0 | 1 | string, args: string, user?: string) =>
      clickbox(
        [...args.split(" "), migrations],
        typeof server === "string" ? server : url(server, user),
        dir,
      ),
    // Applies in this process, where a test can lose an answer.
    apply: (
      wait: number,
      answer: Answer = "arrives",
      token?: string,
      user?: string,
    ) =>
      Effect.flatMap(Migrator, (m) => m.apply(migrations, token)).pipe(
        Effect.provide(Migrator.layer),
        inProcess(url(0, user), wait, answer),
      ),
    // The same for a backfill, on one of the servers.
    job: (
      server: 0 | 1,
      action: string,
      name: string,
      wait: number,
      answer: Answer = "arrives",
      batches?: number,
      concurrency?: number,
      user?: string,
    ) =>
      runJob(migrations, name, action, true, batches, { concurrency }).pipe(
        inProcess(url(server, user), wait, answer),
      ),
    // The same for the commands that keep no journal of their statements.
    correct: (
      action: "schema-restore" | "schema-push",
      wait: number,
      answer: Answer = "arrives",
      token?: string,
      user?: string,
    ) =>
      reconcile(
        migrations,
        action,
        { destructive: true, preserve: true },
        token,
      ).pipe(inProcess(url(0, user), wait, answer)),
  };
});
const rows = <T>(server: 0 | 1, query: string) =>
  Effect.tryPromise(async () => {
    const client = createClient({ url: servers[server] });
    try {
      const result = await client.query({ query, format: "JSONEachRow" });
      return await result.json<T>();
    } finally {
      await client.close();
    }
  });
const columnsOf = (server: 0 | 1, table: string) =>
  Effect.map(
    rows<{ name: string }>(
      server,
      `SELECT name FROM system.columns WHERE concat(database, '.', table) = '${table}' ORDER BY position`,
    ),
    (found) => found.map((c) => c.name).join(),
  );
// How often the database got this statement.
const sentTimes = (database: string, text: string) =>
  count(
    0,
    `system.zookeeper WHERE path = '/clickbox/${database}/log' AND position(value, '${text}') > 0`,
  );
const events =
  "CREATE TABLE events (id UInt64, old String) ENGINE = ReplicatedMergeTree ORDER BY id;\n";

it.live("applies replicated tables, with one history on all servers", () =>
  Effect.gen(function* () {
    const { at, text, migration } = yield* shared(
      "applied",
      events +
        `CREATE TABLE totals (id UInt64, n UInt64) ENGINE = ReplicatedSummingMergeTree ORDER BY id;
CREATE MATERIALIZED VIEW to_totals TO totals AS SELECT id, count() AS n FROM events GROUP BY id;
CREATE VIEW recent AS SELECT id FROM events;
CREATE TABLE brief (id UInt64) ENGINE = ReplicatedMergeTree ORDER BY id;
`,
    );
    for (const server of [0, 1] as const)
      yield* send(
        server,
        // A name in WHERE then means the column, not what SELECT calls the same.
        "CREATE USER applier IDENTIFIED BY 'clickbox' SETTINGS prefer_column_name_to_alias = 1",
      );
    for (const server of [0, 1] as const)
      for (const grant of [
        "ALL ON applied.*",
        "CREATE TABLE, INSERT, SELECT, SHOW ON shared.*",
        "SELECT ON system.clusters",
        "SELECT ON system.database_replicas",
        "SELECT ON system.replicas",
        // For a column with the name of a dropped one, as on one server.
        "SELECT ON system.mutations",
        "SELECT ON system.parts_columns",
      ])
        yield* send(server, `GRANT ${grant} TO applier`);
    yield* at(
      0,
      "migrate apply",
      /the database shared does not exist or is hidden.*CREATE DATABASE shared ENGINE = Replicated\(/,
      "applier",
    );
    yield* replica(0, "shared");
    yield* replica(1, "shared");

    // Nothing here changes a table, so this needs no access to Keeper.
    const plan = yield* text(0, "migrate plan", "applier");
    expect(plan).toMatchObject({ exitCode: 0 });
    expect(own(plan.stderr)).not.toContain("Clickbox:");
    const first = yield* at(0, "migrate apply", undefined, "applier");
    expect(first.applied).toHaveLength(5);
    for (const server of [0, 1] as const) {
      expect((yield* at(server, "migrate status")).applied).toBe(5);
      expect((yield* at(server, "schema diff")).changes).toEqual([]);
    }
    yield* send(1, "INSERT INTO applied.events VALUES (1, 'a'), (1, 'b')");
    yield* send(0, "SYSTEM SYNC REPLICA applied.totals");
    expect(
      yield* rows(0, "SELECT sum(n) = 2 AS ok FROM applied.totals"),
    ).toEqual([{ ok: 1 }]);

    yield* migration(
      "20261202000000_change",
      `ALTER TABLE events ADD COLUMN note String DEFAULT 'it''s', ADD INDEX by_note note TYPE minmax GRANULARITY 1;
ALTER TABLE events ADD PROJECTION by_old (SELECT old ORDER BY old);
ALTER TABLE events MODIFY COLUMN note COMMENT 'a\nb';
ALTER TABLE events MODIFY SETTING max_parts_in_total = 5000;
ALTER TABLE events DROP PROJECTION by_old;
CREATE OR REPLACE VIEW recent AS SELECT id, note FROM events;
ALTER TABLE events DROP COLUMN old;
ALTER TABLE events ADD COLUMN old UInt64;
ALTER TABLE events MODIFY TTL toDateTime(id) + INTERVAL 200 YEAR;
RENAME TABLE brief TO kept;
CREATE DICTIONARY names (id UInt64, n UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'totals')) LAYOUT(FLAT()) LIFETIME(0);
CREATE OR REPLACE DICTIONARY names (id UInt64, n UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'totals')) LAYOUT(HASHED()) LIFETIME(0);
CREATE MATERIALIZED VIEW hourly REFRESH EVERY 1 SECOND APPEND TO totals AS SELECT id, 0 AS n FROM events;
DROP VIEW to_totals;
DROP TABLE kept;
`,
    );
    const missing = /GRANT SELECT ON system\.zookeeper TO/;
    const warned = yield* text(1, "migrate plan --json", "applier");
    expect(warned).toMatchObject({ exitCode: 0 });
    expect(warned.stderr).toMatch(missing);
    const { confirmation } = JSON.parse(warned.stdout);
    const history = yield* count(0, "shared.migrations");
    const apply = "migrate apply --confirm " + confirmation;
    yield* at(1, apply, missing, "applier");
    expect(yield* count(0, "shared.migrations")).toBe(history);
    for (const server of [0, 1] as const)
      yield* send(server, "GRANT SELECT ON system.zookeeper TO applier");
    // The plan is from the other server. All of them share its approval.
    const second = yield* at(0, apply, undefined, "applier");
    expect(second.applied).toHaveLength(15);
    for (const server of [0, 1] as const) {
      expect(yield* columnsOf(server, "applied.events")).toBe("id,note,old");
      expect((yield* at(server, "migrate status")).pending).toBe(0);
      expect((yield* at(server, "schema diff")).changes).toEqual([]);
    }

    // The proof after a lost answer needs exactly one log entry for each attempt.
    // The server must not use the ID for anything else, also not for a refresh.
    yield* waitFor(
      count(
        0,
        "system.view_refreshes WHERE database = 'applied' AND last_success_time IS NOT NULL",
      ).pipe(Effect.filterOrFail((n) => n > 0)),
    );
    const logged = yield* rows<{ id: string; n: number }>(
      0,
      "SELECT extract(value, 'initial_query_id: ([^\\n]*)') AS id, toUInt32(count()) AS n FROM system.zookeeper WHERE path = '/clickbox/applied/log' AND value LIKE '%query: %' GROUP BY id",
    );
    const attempts = yield* rows<{ attempt: string }>(
      0,
      "SELECT DISTINCT attempt FROM shared.migrations WHERE phase = 'succeeded'",
    );
    expect(attempts).toHaveLength(20);
    for (const { attempt } of attempts)
      expect(logged.filter((e) => e.id === attempt)).toMatchObject([{ n: 1 }]);

    // A plain table would hold other rows on each server.
    yield* migration(
      "20261203000000_plain",
      "CREATE TABLE plain (id UInt64) ENGINE = MergeTree ORDER BY id;\n",
    );
    yield* at(
      0,
      "migrate apply",
      /plain has no replicated engine, and applied has 2 replicas/,
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("lets a view read only rows that all servers have", () =>
  Effect.gen(function* () {
    const target = `CREATE TABLE totals (source String, n UInt64) ENGINE = ReplicatedSummingMergeTree ORDER BY source;
`;
    const view = (name: string, from: string, rest = "") =>
      `CREATE MATERIALIZED VIEW ${name} ${rest}TO totals AS SELECT '${name}' AS source, count() AS n FROM ${from};\n`;
    const { at, text, migration, apply, dir, fs } = yield* shared(
      "fed",
      target +
        events +
        view("of_theirs", "theirs") +
        view("of_each", "each") +
        view("of_events", "events"),
    );
    // Somebody else has a replicated table, and one with other rows on each server.
    for (const [name, engine] of [
      ["theirs", "ReplicatedMergeTree"],
      ["each", "MergeTree"],
    ])
      yield* send(
        0,
        `CREATE TABLE ${name} (id UInt64) ENGINE = ${engine} ORDER BY id`,
        "fed",
      );
    yield* at(1, "schema pull --external --table theirs --table each");
    expect(
      yield* fs.readFileString(join(dir, "external", "theirs.sql")),
    ).toContain("ENGINE = ReplicatedMergeTree ORDER BY id");
    expect(own((yield* text(0, "migrate plan")).stderr)).not.toContain(
      "Clickbox:",
    );
    expect((yield* at(0, "migrate apply")).applied).toHaveLength(5);
    expect((yield* at(1, "schema diff")).changes).toEqual([]);

    // Each server gets one row for each table.
    for (const server of [0, 1] as const)
      for (const name of ["theirs", "each", "events"])
        yield* send(
          server,
          `INSERT INTO ${name} (id) VALUES (${server})`,
          "fed",
        );
    for (const server of [0, 1] as const) {
      yield* send(server, "SYSTEM SYNC REPLICA fed.totals");
      expect(
        yield* rows(
          server,
          "SELECT source, toUInt32(sum(n)) AS n FROM fed.totals GROUP BY source ORDER BY source",
        ),
      ).toEqual([
        { source: "of_each", n: 2 },
        { source: "of_events", n: 2 },
        { source: "of_theirs", n: 2 },
      ]);
    }

    // Refuses the next migration, warns in the plan, and sends nothing.
    const next = "20261202000000_next";
    const history = yield* count(0, "shared.migrations");
    const refused = Effect.fnUntraced(function* (sql: string, reason: RegExp) {
      yield* migration(next, sql);
      const plan = yield* text(0, "migrate plan");
      expect(plan).toMatchObject({ exitCode: 0 });
      expect(plan.stderr).toContain("migrate apply would stop.");
      expect(plan.stderr).toMatch(reason);
      yield* at(0, "migrate apply", reason);
      expect(yield* count(0, "shared.migrations")).toBe(history);
      return plan.stderr;
    });
    const other = /reads the stored rows of each, which uses MergeTree/;
    yield* refused(
      view("hourly", "each", "REFRESH EVERY 1 HOUR APPEND "),
      other,
    );
    yield* refused(
      view("joined", "events INNER JOIN each ON events.id = each.id"),
      other,
    );

    // A replica outside the database gets rows that no view sees.
    yield* send(1, "CREATE DATABASE outside");
    const outsider = Effect.fnUntraced(function* (table: string) {
      const [found] = yield* rows<{ path: string }>(
        1,
        `SELECT zookeeper_path AS path FROM system.replicas WHERE database = 'fed' AND table = '${table}'`,
      );
      yield* send(
        1,
        `CREATE TABLE outside.${table} (id UInt64${table === "events" ? ", old String" : ""}) ENGINE = ReplicatedMergeTree('${found!.path}', 'outsider') ORDER BY id`,
      );
    });
    const leave = (table: string) =>
      send(1, `DROP TABLE outside.${table} SYNC`);
    for (const table of ["theirs", "events"]) {
      yield* outsider(table);
      // Changing a table first does not hide what it is.
      if (table === "events")
        yield* refused(
          "ALTER TABLE events ADD COLUMN extra UInt64;\n" +
            view("again", table),
          /View again reads events, which has 3 replicas/,
        );
      const warned = yield* refused(
        `CREATE TABLE early (id UInt64) ENGINE = ReplicatedMergeTree ORDER BY id;\n` +
          view("again", table),
        new RegExp(
          `View again reads ${table}, which has 3 replicas, but the database has 2`,
        ),
      );
      // The view that exists already misses rows too.
      expect(warned).toContain(`View of_${table} reads ${table}, which has 3`);
      yield* leave(table);
    }
    yield* send(1, "INSERT INTO fed.theirs VALUES (2)");
    yield* outsider("theirs");
    yield* send(1, "INSERT INTO outside.theirs VALUES (3)");
    yield* send(0, "SYSTEM SYNC REPLICA fed.theirs");
    expect(yield* count(0, "fed.theirs")).toBe(4);
    yield* send(0, "SYSTEM SYNC REPLICA fed.totals");
    expect(
      yield* rows(
        0,
        "SELECT toUInt32(sum(n)) AS n FROM fed.totals WHERE source = 'of_theirs'",
      ),
    ).toEqual([{ n: 3 }]);
    yield* leave("theirs");

    // One that joins during the run stops it right before the view.
    expect(
      yield* Effect.flip(apply(5000, { after: outsider("events") })),
    ).toMatchObject({
      reason: expect.stringMatching(/View again reads events, which has 3/),
    });
    // Only the first statement is in the history, so nothing is unfinished.
    expect(yield* count(0, "shared.migrations")).toBe(history + 2);
    const stopped = yield* at(0, "migrate status");
    expect(stopped.pending).toBe(1);
    expect(stopped.blocked).toBeFalsy();
    yield* leave("events");
    expect((yield* at(1, "migrate apply")).applied).toHaveLength(1);

    // Somebody gives a view another query by hand. The warning is about that one.
    yield* outsider("theirs");
    yield* send(
      0,
      "ALTER TABLE of_each MODIFY QUERY SELECT 'of_each' AS source, count() AS n FROM theirs",
      "fed",
    );
    const accept = yield* text(0, "schema accept --preserve-history --json");
    expect(accept.exitCode, accept.stdout).toBe(0);
    expect(accept.stderr).toContain("View of_each reads theirs, which has 3");
    yield* at(
      0,
      "schema accept --preserve-history --confirm " +
        JSON.parse(accept.stdout).confirmation,
    );
    expect((yield* at(1, "schema diff")).changes).toEqual([]);
    // Also without anything to accept.
    expect((yield* text(1, "schema accept")).stderr).toContain(
      "View of_each reads theirs, which has 3",
    );
    yield* leave("theirs");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// In this process, so it needs a real clock.
it.live("stops until every server has a change, and sends it once", () =>
  Effect.gen(function* () {
    const { at, migration, apply } = yield* shared("late", events);
    yield* at(0, "migrate apply");
    const queue = (action: "STOP" | "START") =>
      send(1, `SYSTEM ${action} REPLICATION QUEUES late.events`);
    yield* migration(
      "20261202000000_note",
      "ALTER TABLE events ADD COLUMN note String;\nCREATE VIEW notes AS SELECT note FROM events;\n",
    );
    yield* queue("STOP");
    expect(yield* Effect.flip(apply(1500))).toMatchObject({
      _tag: "ExecutionUncertain",
      reason: expect.stringMatching(
        /accepted this statement.*Replica replica2 still has an older definition of events.*Nothing needs to be sent again/,
      ),
    });
    // The answer and the DDL log called this done.
    expect(yield* columnsOf(1, "late.events")).toBe("id,old");
    const { attempt, blocked } = yield* at(0, "migrate status");
    expect(blocked).toBe(true);
    const behind = /replica2 still has an older definition of events/;
    yield* at(0, "migrate apply", behind);
    yield* at(1, "migrate apply", behind);
    yield* at(0, "migrate resolve " + attempt, behind);
    expect(
      yield* count(
        0,
        "system.tables WHERE database = 'late' AND name = 'notes'",
      ),
    ).toBe(0);

    yield* queue("START");
    // It records the first statement and sends only the second one.
    expect((yield* at(1, "migrate apply")).applied).toHaveLength(1);
    expect(yield* columnsOf(1, "late.events")).toBe("id,old,note");
    expect(yield* sentTimes("late", "ADD COLUMN `note`")).toBe(1);

    // The definition is there, but the parts of one server are not done.
    yield* send(
      0,
      "INSERT INTO late.events (id) SELECT number FROM numbers(1000) SETTINGS insert_quorum = 2",
    );
    yield* migration(
      "20261203000000_drop",
      "ALTER TABLE events DROP COLUMN old;\n",
    );
    const { confirmation } = yield* at(0, "migrate plan");
    yield* send(1, "SYSTEM STOP MERGES late.events");
    yield* send(1, "SYSTEM STOP FETCHES late.events");
    expect(
      yield* Effect.flip(apply(1500, "arrives", confirmation)),
    ).toMatchObject({
      reason: expect.stringMatching(
        /replica2 is still changing the stored parts of events/,
      ),
    });
    // An account that cannot see the mutations must not call this done.
    const open = (yield* at(0, "migrate status")).attempt;
    for (const statement of [
      "CREATE USER masked IDENTIFIED BY 'clickbox'",
      "GRANT CURRENT GRANTS(ALL ON *.*) TO masked",
      "CREATE ROW POLICY mask ON system.zookeeper USING NOT endsWith(path, '/mutations') TO masked",
    ])
      yield* send(0, statement);
    const hidden = /cannot see everything that Keeper has for events/;
    yield* at(0, "migrate resolve " + open, hidden, "masked");
    yield* at(0, "migrate apply", hidden, "masked");
    expect((yield* at(1, "migrate status")).attempt).toBe(open);
    yield* send(0, "DROP ROW POLICY mask ON system.zookeeper");
    yield* send(1, "SYSTEM START MERGES late.events");
    yield* send(1, "SYSTEM START FETCHES late.events");
    yield* waitFor(at(1, "migrate resolve " + open));
    expect((yield* at(0, "migrate status")).pending).toBe(0);
    expect(yield* sentTimes("late", "DROP COLUMN old")).toBe(1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// What Clickbox reads in Keeper about the ALTERs of a table.
const tableInKeeper = Effect.fnUntraced(function* (name: string) {
  const [database, table] = name.split(".");
  const [found] = yield* rows<{ path: string }>(
    0,
    `SELECT zookeeper_path AS path FROM system.replicas WHERE database = '${database}' AND table = '${table}'`,
  );
  const read = (sql: string) =>
    rows<{ value: string }>(
      0,
      `SELECT value FROM system.zookeeper WHERE path = '${found!.path}/${sql}`,
    );
  return {
    version: Effect.map(
      rows<{ version: number }>(
        0,
        `SELECT version FROM system.zookeeper WHERE path = '${found!.path}' AND name = 'metadata'`,
      ),
      ([row]) => row!.version,
    ),
    mutationsLike: (command: string) =>
      Effect.map(
        read(`mutations' AND position(value, '${command}') > 0`),
        (all) => all.length,
      ),
    mutations: (version: number) =>
      Effect.map(
        read(`mutations' AND value LIKE '%alter version: ${version}'`),
        (all) => all.length,
      ),
    altered: (version: number) =>
      Effect.map(
        read(
          `log' AND value LIKE '%\\nalter\\nalter_version\\n${version}\\n%'`,
        ),
        ([row]) => /have_mutation\n(\d)/.exec(row?.value ?? "")?.[1],
      ),
  };
});

it.live("does not call a change done after its mutation was killed", () =>
  Effect.gen(function* () {
    const { at, text, migration, apply } = yield* shared("killed", events);
    yield* at(0, "migrate apply");
    const run = (sql: string, server: 0 | 1 = 0) => send(server, sql, "killed");
    const merges = (server: 0 | 1, action: "STOP" | "START") =>
      Effect.forEach(["MERGES", "FETCHES"], (what) =>
        run(`SYSTEM ${action} ${what} events`, server),
      );
    const kill = (server: 0 | 1) =>
      run(
        "KILL MUTATION WHERE database = 'killed' AND table = 'events' SYNC",
        server,
      );
    // The query of the recovery guide.
    const undefinedColumns = (server: 0 | 1) =>
      Effect.map(
        rows<{ column: string }>(
          server,
          `SELECT DISTINCT column FROM system.parts_columns
          WHERE database = 'killed' AND table = 'events' AND active AND column NOT IN (
            SELECT name FROM system.columns WHERE database = 'killed' AND table = 'events'
          )`,
        ),
        (found) => found.map((row) => row.column),
      );
    const gone =
      /Keeper no longer has the mutation.*recovery#a-stopped-change-of-a-replicated-table/s;
    // Neither command records it, also after a later mutation that every replica
    // has finished.
    const blocked = Effect.fnUntraced(function* () {
      const { attempt } = yield* at(0, "migrate status");
      yield* run("ALTER TABLE events DELETE WHERE id = 1000000");
      yield* run("SYSTEM SYNC REPLICA events");
      yield* run("SYSTEM SYNC REPLICA events", 1);
      for (const server of [0, 1] as const) {
        yield* at(server, "migrate apply", gone);
        yield* at(server, "migrate resolve " + attempt, gone);
      }
      return attempt as string;
    });
    // What the guide says for parts with old files.
    const rewrite = run(
      "OPTIMIZE TABLE events FINAL SETTINGS optimize_skip_merged_partitions = 0, optimize_throw_if_noop = 1, alter_sync = 2",
    );
    const repaired = Effect.fnUntraced(function* (attempt: string) {
      yield* at(1, `migrate resolve ${attempt} --repaired`);
      expect((yield* at(0, "migrate status")).pending).toBe(0);
      expect((yield* text(1, "migrate status")).stdout).toMatch(
        /recorded with --repaired/,
      );
    });
    const refused = (attempt: string, reason: RegExp) =>
      at(0, `migrate resolve ${attempt} --repaired`, reason);

    // The other server has not finished it.
    yield* run(
      "INSERT INTO events SELECT number, 'a' FROM numbers(1000) SETTINGS insert_quorum = 2",
    );
    yield* migration(
      "20261202000000_drop",
      "ALTER TABLE events DROP COLUMN old;\n",
    );
    const plan = Effect.map(
      at(0, "migrate plan"),
      (found) => found.confirmation as string,
    );
    yield* merges(1, "STOP");
    const first = yield* Effect.flip(
      apply(1500, { after: kill(1) }, yield* plan),
    );
    expect(first).toMatchObject({
      _tag: "ExecutionUncertain",
      reason: expect.stringMatching(gone),
    });
    expect(first).toMatchObject({
      reason: expect.stringMatching(/Look at replica2 first/),
    });
    expect(yield* undefinedColumns(1)).toEqual(["old"]);
    yield* merges(1, "START");
    const dropped = yield* blocked();
    yield* rewrite;
    for (const server of [0, 1] as const)
      expect(yield* undefinedColumns(server)).toEqual([]);
    yield* repaired(dropped);
    expect(yield* sentTimes("killed", "DROP COLUMN old")).toBe(1);

    // The server that got the statement has not finished it either. The log of
    // the database says that both have, and the parts have the final names.
    const stopHere = Effect.fnUntraced(function* () {
      for (const server of [0, 1] as const) yield* merges(server, "STOP");
      const token = yield* plan;
      const running = yield* Effect.forkChild(
        Effect.flip(apply(1500, "arrives", token)),
      );
      yield* waitFor(
        count(
          0,
          "system.mutations WHERE database = 'killed' AND table = 'events' AND NOT is_done",
        ).pipe(Effect.filterOrFail((n) => n === 1)),
      );
      yield* kill(0);
      const error = yield* Fiber.join(running);
      expect(error).toMatchObject({
        _tag: "ExecutionUncertain",
        reason: expect.stringMatching(gone),
      });
      for (const server of [0, 1] as const) yield* merges(server, "START");
    });
    yield* migration(
      "20261203000000_index",
      "ALTER TABLE events ADD COLUMN day Date DEFAULT today();\nALTER TABLE events ADD INDEX by_id id TYPE minmax GRANULARITY 1;\n",
    );
    yield* at(0, "migrate apply");
    yield* run(
      "INSERT INTO events (id) SELECT number FROM numbers(1000) SETTINGS insert_quorum = 2",
    );
    yield* rewrite;
    yield* migration(
      "20261204000000_drop",
      "ALTER TABLE events DROP INDEX by_id;\n",
    );
    yield* stopHere();
    const index = yield* blocked();
    yield* rewrite;
    yield* repaired(index);

    yield* migration(
      "20261205000000_ttl",
      "ALTER TABLE events MODIFY TTL day + INTERVAL 1 YEAR;\n",
    );
    yield* stopHere();
    const ttl = yield* blocked();
    // An unfinished mutation refuses it.
    yield* merges(1, "STOP");
    yield* run(
      "ALTER TABLE events MATERIALIZE TTL SETTINGS mutations_sync = 1",
    );
    yield* refused(ttl, /replica2 is still changing the stored parts/);
    yield* merges(1, "START");
    yield* run(
      "ALTER TABLE events MATERIALIZE TTL SETTINGS mutations_sync = 2",
    );
    yield* repaired(ttl);

    // While its values are only stored under the old name, no merge may run.
    yield* migration(
      "20261206000000_rename",
      "ALTER TABLE events RENAME COLUMN day TO date;\n",
    );
    yield* stopHere();
    for (const server of [0, 1] as const) {
      yield* run("SYSTEM STOP MERGES events", server);
      expect(yield* undefinedColumns(server)).toEqual(["day"]);
    }
    yield* run("INSERT INTO events (id) SETTINGS insert_quorum = 2 VALUES (1)");
    for (const server of [0, 1] as const)
      expect(yield* undefinedColumns(server)).toEqual(["day"]);

    // A new table with this name proves nothing about the old one.
    const { attempt } = yield* at(0, "migrate status");
    yield* run("DROP TABLE events SYNC");
    yield* run(
      "CREATE TABLE events (id UInt64, date Date DEFAULT today()) ENGINE = ReplicatedMergeTree ORDER BY id TTL date + INTERVAL 1 YEAR",
    );
    yield* refused(attempt, /is not the table that the statement changed/);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("clears and builds projections on every server", () =>
  Effect.gen(function* () {
    const { at, migration, apply } = yield* shared("projected", events);
    yield* at(0, "migrate apply");
    const run = (sql: string, server: 0 | 1 = 0) =>
      send(server, sql, "projected");
    const second = (action: "STOP" | "START") =>
      Effect.forEach(["MERGES", "FETCHES"], (what) =>
        run(`SYSTEM ${action} ${what} events`, 1),
      );
    // Both servers have the projection, or neither has it.
    const built = Effect.fnUntraced(function* (wanted: boolean) {
      for (const server of [0, 1] as const)
        expect(
          (yield* count(
            server,
            "system.projection_parts WHERE database = 'projected' AND table = 'events' AND active",
          )) > 0,
        ).toBe(wanted);
    });
    const { mutationsLike } = yield* tableInKeeper("projected.events");
    const pending = Effect.fnUntraced(function* (n: number) {
      const status = yield* at(1, "migrate status");
      expect(status.pending).toBe(n);
      return status.attempt as string;
    });
    yield* run(
      "INSERT INTO events SELECT number, 'a' FROM numbers(1000) SETTINGS insert_quorum = 2",
    );
    let day = 1;
    const next = Effect.fnUntraced(function* (sql: string) {
      yield* migration(
        `202701${String(++day).padStart(2, "0")}000000_next`,
        sql + ";\n",
      );
      return (yield* at(0, "migrate plan")).confirmation as string;
    });
    const first = yield* next(
      "ALTER TABLE events ADD PROJECTION p (SELECT id ORDER BY old)",
    );
    yield* at(0, "migrate apply --confirm " + first);

    const guide = /recovery#projections-of-replicated-tables/;
    for (const [kind, builds] of [
      ["MATERIALIZE", true],
      ["CLEAR", false],
    ] as const) {
      const sql = `ALTER TABLE events ${kind} PROJECTION p`;
      const other = `ALTER TABLE events ${builds ? "CLEAR" : "MATERIALIZE"} PROJECTION p SETTINGS mutations_sync = 2`;
      const byHand = run(sql + " SETTINGS mutations_sync = 2", 1);
      const sent = mutationsLike(`(${kind} PROJECTION p)`);

      // The second server needs longer.
      const token = yield* next(sql);
      const before = yield* sent;
      yield* second("STOP");
      expect(yield* Effect.flip(apply(1000, "arrives", token))).toMatchObject({
        _tag: "ExecutionUncertain",
        reason: expect.stringMatching(/replica2 is still changing/),
      });
      const slow = yield* pending(1);
      yield* at(1, "migrate resolve " + slow, /replica2 is still changing/);
      yield* second("START");
      yield* waitFor(at(1, "migrate resolve " + slow));
      yield* pending(0);
      yield* built(builds);
      expect(yield* sent).toBe(before + 1);

      // Somebody kills it, and later runs the statement by hand.
      yield* run(other);
      const killed = yield* next(sql);
      yield* second("STOP");
      expect(
        yield* Effect.flip(
          apply(
            1000,
            {
              after: run(
                "KILL MUTATION WHERE database = 'projected' AND NOT is_done SYNC",
                1,
              ),
            },
            killed,
          ),
        ),
      ).toMatchObject({
        _tag: "ExecutionUncertain",
        reason: expect.stringMatching(guide),
      });
      yield* second("START");
      const stopped = yield* pending(1);
      for (const server of [0, 1] as const) {
        yield* at(server, "migrate apply", guide);
        yield* at(server, "migrate resolve " + stopped, guide);
      }
      yield* at(
        0,
        `migrate resolve ${stopped} --repaired`,
        /can run twice, and then Clickbox can prove them/,
      );
      yield* byHand;
      yield* at(1, "migrate resolve " + stopped);
      yield* pending(0);
      yield* built(builds);

      // The answer is lost, and nobody knows whether the request arrived.
      yield* run(other);
      const missing = yield* next(sql);
      expect(
        yield* Effect.flip(apply(1000, "never sent", missing)),
      ).toMatchObject({ _tag: "ExecutionUncertain" });
      const unknown = yield* pending(1);
      yield* at(0, "migrate resolve " + unknown, guide);
      yield* byHand;
      yield* at(0, "migrate apply");
      yield* pending(0);
      yield* built(builds);

      // It did arrive. Every replica needs both, also the one by hand.
      yield* run(other);
      const lost = yield* next(sql);
      const earlier = yield* sent;
      yield* second("STOP");
      expect(yield* Effect.flip(apply(1000, "lost", lost))).toMatchObject({
        _tag: "ExecutionUncertain",
        reason: expect.stringMatching(/replica2 is still changing/),
      });
      yield* run(sql);
      expect(yield* sent).toBe(earlier + 2);
      const twice = yield* pending(1);
      yield* at(0, "migrate resolve " + twice, /Replica replica2 .*still/);
      yield* second("START");
      yield* waitFor(at(0, "migrate resolve " + twice));
      yield* pending(0);
      yield* built(builds);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("follows one of two projections whose names look the same", () =>
  Effect.gen(function* () {
    const { at, migration, apply } = yield* shared("bytes", events);
    yield* at(0, "migrate apply");
    const [name, other] = ["`p\\xFF`", "`p\uFFFD`"];
    yield* migration(
      "20270102000000_add",
      [name, other]
        .map(
          (n) =>
            `ALTER TABLE events ADD PROJECTION ${n} (SELECT id ORDER BY old);\n`,
        )
        .join(""),
    );
    const add = yield* at(0, "migrate plan");
    yield* at(0, "migrate apply --confirm " + add.confirmation);
    const build = (n: string) =>
      `ALTER TABLE events MATERIALIZE PROJECTION ${n}`;
    yield* migration("20270103000000_build", build(name!) + ";\n");
    const { confirmation } = yield* at(0, "migrate plan");
    expect(
      yield* Effect.flip(apply(1000, "never sent", confirmation)),
    ).toMatchObject({ _tag: "ExecutionUncertain" });
    const { attempt } = yield* at(0, "migrate status");
    // The other one proves nothing.
    yield* send(0, build(other!) + " SETTINGS mutations_sync = 2", "bytes");
    yield* at(
      0,
      "migrate resolve " + attempt,
      /recovery#projections-of-replicated-tables/,
    );
    yield* send(1, build(name!) + " SETTINGS mutations_sync = 2", "bytes");
    yield* at(0, "migrate resolve " + attempt);
    expect((yield* at(1, "migrate status")).pending).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("inserts rows and waits until every server has them", () =>
  Effect.gen(function* () {
    const { at, text, migration, apply } = yield* shared(
      "seeded",
      `CREATE TABLE events (id UInt64, a String) ENGINE = ReplicatedMergeTree ORDER BY id SETTINGS async_insert = 1;
CREATE TABLE copies (id UInt64) ENGINE = ReplicatedMergeTree ORDER BY id;
CREATE TABLE odd (id UInt64) ENGINE = ReplicatedMergeTree ORDER BY id SETTINGS min_replicated_logs_to_keep = 0, cleanup_delay_period = 1, cleanup_delay_period_random_add = 0, max_cleanup_delay_period = 1;
CREATE TABLE never (id UInt64) ENGINE = ReplicatedMergeTree ORDER BY id;
CREATE MATERIALIZED VIEW to_never TO never AS SELECT id FROM events WHERE id > 1000;
CREATE MATERIALIZED VIEW to_copies TO copies AS SELECT id FROM events;
CREATE MATERIALIZED VIEW to_odd TO odd AS SELECT id FROM copies WHERE id % 2 = 1;
`,
    );
    // Its settings would queue the rows and leave out those of a second seed.
    for (const server of [0, 1] as const) {
      yield* send(
        server,
        "CREATE USER seeder IDENTIFIED BY 'clickbox' SETTINGS async_insert = 1, wait_for_async_insert = 0, async_insert_busy_timeout_max_ms = 5000, async_insert_busy_timeout_min_ms = 5000, deduplicate_insert = 'enable', materialized_views_ignore_errors = 1, insert_quorum = 3",
      );
      for (const grant of [
        "ALL ON seeded.*",
        "CREATE TABLE, INSERT, SELECT, SHOW ON shared.*",
        "SELECT ON system.*",
      ])
        yield* send(server, `GRANT ${grant} TO seeder`);
    }
    const counts = Effect.fnUntraced(function* (server: 0 | 1) {
      const found = [];
      for (const table of ["events", "copies", "odd"])
        found.push(yield* count(server, "seeded." + table));
      return found;
    });
    const second = (action: "STOP" | "START", table: string) =>
      send(1, `SYSTEM ${action} FETCHES seeded.${table}`);
    const pending = Effect.fnUntraced(function* (n: number) {
      const status = yield* at(1, "migrate status");
      expect(status.pending).toBe(n);
      return status.attempt as string;
    });
    let day = 1;
    const next = (...sql: string[]) =>
      migration(
        `202701${String(++day).padStart(2, "0")}000000_next`,
        sql.map((s) => s + ";\n").join(""),
      );
    yield* at(0, "migrate apply");

    // Both seeds write the same rows.
    const seed = "INSERT INTO events VALUES (1, 'a'), (2, 'b')";
    yield* next(seed, seed);
    yield* at(0, "migrate apply", undefined, "seeder");
    for (const server of [0, 1] as const)
      expect(yield* counts(server)).toEqual([4, 4, 2]);
    yield* pending(0);
    const phases = yield* rows<{ phases: string[] }>(
      1,
      "SELECT arraySort(groupArray(phase)) AS phases FROM shared.migrations WHERE database_name = 'seeded' AND path LIKE '20270102000000_next%' GROUP BY attempt",
    );
    expect(phases).toEqual(
      Array(2).fill({ phases: ["confirmed", "started", "verified"] }),
    );

    // The second server cannot fetch what the second view wrote.
    yield* second("STOP", "odd");
    yield* next("INSERT INTO events VALUES (3, 'c')");
    expect(yield* Effect.flip(apply(1000))).toMatchObject({
      _tag: "ExecutionUncertain",
      reason: expect.stringMatching(
        /replica2 does not have all rows of odd yet/,
      ),
    });
    expect(yield* counts(0)).toEqual([5, 5, 3]);
    expect(yield* counts(1)).toEqual([5, 5, 2]);
    const slow = yield* pending(1);
    expect((yield* text(1, "migrate status")).stdout).toMatch(
      /Not finished: attempt .* ClickHouse accepted this INSERT/,
    );
    for (const server of [0, 1] as const)
      yield* send(server, "SYSTEM FLUSH LOGS");
    yield* at(0, "migrate apply", /replica2 does not have all rows of odd yet/);
    // The history shows that ClickHouse confirmed it, so any server can check.
    yield* at(
      1,
      "migrate resolve " + slow,
      /replica2 does not have all rows of odd yet/,
    );
    yield* second("START", "odd");
    yield* waitFor(at(0, "migrate apply"));
    yield* pending(0);

    // Without the row that every server confirms, nothing shows that a server is
    // up to date. So this stops before it looks at the replicas.
    for (const [i, noted] of (["never sent", "lost"] as const).entries()) {
      yield* next(`INSERT INTO events VALUES (${2 * i + 10}, 'n')`);
      expect(yield* Effect.flip(apply(1000, { noted }))).toMatchObject({
        _tag: "ExecutionUncertain",
        accepted: true,
        reason: expect.stringMatching(
          /^ClickHouse accepted this INSERT, but Clickbox could not confirm/,
        ),
      });
      const open = yield* pending(1);
      expect(
        yield* rows(
          0,
          `SELECT arraySort(groupArray(phase)) AS phases FROM shared.migrations WHERE attempt = '${open}'`,
        ),
      ).toEqual([
        { phases: noted === "lost" ? ["confirmed", "started"] : ["started"] },
      ]);
      yield* send(0, "SYSTEM FLUSH LOGS");
      yield* at(0, "migrate resolve " + open);
      yield* pending(0);
    }
    for (const server of [0, 1] as const)
      expect(yield* counts(server)).toEqual([7, 7, 3]);

    // Only the server that got it can prove it after a lost answer.
    yield* next("INSERT INTO events VALUES (5, 'd')");
    expect(yield* Effect.flip(apply(1000, "lost"))).toMatchObject({
      _tag: "ExecutionUncertain",
    });
    const lost = yield* pending(1);
    const recorded = Effect.map(
      rows<{ phases: string[] }>(
        0,
        `SELECT arraySort(groupArray(phase)) AS phases FROM shared.migrations WHERE attempt = '${lost}'`,
      ),
      ([row]) => row!.phases,
    );
    expect(yield* recorded).toEqual(["started", "unknown"]);
    for (const server of [0, 1] as const)
      yield* send(server, "SYSTEM FLUSH LOGS");
    yield* at(1, "migrate resolve " + lost, /Cannot prove INSERT outcome/);
    // The query log proves the insert, but the second server lacks rows of a view.
    yield* second("STOP", "odd");
    yield* send(0, "INSERT INTO seeded.odd VALUES (99)");
    // ClickHouse removes the entry from the log, although it is not fetched yet.
    yield* waitFor(
      Effect.flatMap(
        rows<{ n: string }>(
          0,
          "SELECT toString(count()) AS n FROM system.zookeeper WHERE path = (SELECT any(zookeeper_path) || '/log' FROM system.replicas WHERE database = 'seeded' AND table = 'odd')",
        ),
        ([log]) =>
          log?.n === "0"
            ? Effect.void
            : Effect.fail(new Error(`The log has ${log?.n} entries.`)),
      ),
    );
    yield* at(0, "migrate resolve " + lost, /replica2 does not have all rows/);
    expect(yield* recorded).toEqual(["confirmed", "started", "unknown"]);
    yield* second("START", "odd");
    yield* waitFor(at(1, "migrate resolve " + lost));
    expect(yield* recorded).toEqual([
      "confirmed",
      "started",
      "unknown",
      "verified",
    ]);
    yield* pending(0);
    for (const server of [0, 1] as const)
      expect(yield* counts(server)).toEqual([8, 8, 5]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("does not call a seed failed or done without a proof", () =>
  Effect.gen(function* () {
    for (const server of [0, 1] as const)
      yield* send(
        server,
        "CREATE USER careless IDENTIFIED BY 'clickbox' SETTINGS materialized_views_ignore_errors = 1",
      );
    for (const [name, answer] of [
      ["seedfails", "arrives"],
      ["seedunsent", "never sent"],
    ] as const) {
      const { at, migration, apply } = yield* shared(name, events);
      for (const server of [0, 1] as const)
        for (const grant of [
          `ALL ON ${name}.*`,
          "CREATE TABLE, INSERT, SELECT, SHOW ON shared.*",
          "SELECT ON system.*",
        ])
          yield* send(server, `GRANT ${grant} TO careless`);
      yield* at(0, "migrate apply");
      // One that Clickbox does not manage, and that fails after the table has the rows.
      if (name === "seedfails")
        yield* send(
          0,
          `CREATE MATERIALIZED VIEW default.fails ENGINE = Memory AS SELECT throwIf(id = 7) AS x FROM ${name}.events`,
        );
      yield* migration(
        "20270102000000_seed",
        "INSERT INTO events VALUES (7, 'a');\n",
      );
      expect(
        yield* Effect.flip(apply(1000, answer, undefined, "careless")),
      ).toMatchObject({
        _tag: "ExecutionUncertain",
      });
      for (const server of [0, 1] as const)
        yield* send(server, "SYSTEM FLUSH LOGS");
      const { attempt } = yield* at(1, "migrate status");
      for (const server of [0, 1] as const)
        for (const command of ["apply", "resolve " + attempt])
          yield* at(
            server,
            "migrate " + command,
            command === "apply" && answer !== "arrives"
              ? /./
              : /Cannot prove INSERT outcome/,
          );
      expect((yield* at(0, "migrate status")).pending).toBe(1);
      expect(
        yield* count(
          0,
          `system.query_log WHERE type = 'QueryStart' AND query_id = '${attempt}'`,
        ),
      ).toBe(answer === "arrives" ? 1 : 0);
      if (answer === "arrives") continue;
      // As the recovery guide says, once the request can no longer arrive.
      yield* Effect.tryPromise(async () => {
        const client = createClient({ url: servers[1], database: name });
        try {
          await client.command({
            query: "INSERT INTO events VALUES (7, 'a')",
            query_id: attempt,
            clickhouse_settings: {
              async_insert: 0,
              async_insert_max_data_size: 0,
              wait_for_async_insert: 1,
              deduplicate_insert: "disable",
            } as Record<string, string | number>,
          });
        } finally {
          await client.close();
        }
      });
      yield* send(1, "SYSTEM FLUSH LOGS");
      yield* at(0, "migrate resolve " + attempt, /Cannot prove INSERT outcome/);
      yield* at(1, "migrate resolve " + attempt);
      expect((yield* at(0, "migrate status")).pending).toBe(0);
    }
    yield* send(0, "DROP TABLE default.fails");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const jobFiles = Effect.fnUntraced(function* (
  { fs, dir }: { fs: FileSystem.FileSystem; dir: string },
  name: string,
  files: {
    destination?: string;
    to?: number;
    size?: number;
    concurrency?: number;
    column?: string;
    type?: string;
    select?: string;
    verify?: string;
  } = {},
) {
  const {
    destination = "copies",
    to = 40,
    size = 10,
    concurrency = 1,
    column = "id",
    type = "UInt64",
    select = "id",
    verify = "1",
  } = files;
  const path = join(dir, "backfills", name);
  yield* fs.makeDirectory(path, { recursive: true });
  const bounds = `WHERE ${column} >= {from:${type}} AND ${column} < {to:${type}}`;
  for (const [file, content] of Object.entries({
    "backfill.json": JSON.stringify({
      version: 2,
      strategy: "range",
      source: "events",
      destination,
      range: { column, type, from: 0, to },
      batchSize: size,
      concurrency,
    }),
    "backfill.sql": `INSERT INTO ${destination} (id) SELECT ${select} FROM events ${bounds}`,
    // Like the check that Clickbox writes, it reads only one server.
    "verify.sql": `SELECT (SELECT (count(), sum(id)) FROM events ${bounds}) = (SELECT (count(), sum(id)) FROM ${destination} WHERE id >= {from:${type}} AND id < {to:${type}}) AND ${verify} AS ok`,
  }))
    yield* fs.writeFileString(join(path, file), content);
});
const copySchema = `CREATE TABLE events (id UInt64) ENGINE = ReplicatedMergeTree ORDER BY id;
CREATE TABLE copies (id UInt64) ENGINE = ReplicatedMergeTree ORDER BY id;
`;
const phasesOf = (database: string, job: string) =>
  Effect.map(
    rows<{ row: string }>(
      0,
      `SELECT concat(path, ' ', phase) AS row FROM shared.migrations_backfills WHERE database_name = '${database}' AND startsWith(path, '${job}/') ORDER BY path, phase`,
    ),
    (found) => found.map((r) => r.row.slice(job.length + 1)),
  );
const insertsInto = Effect.fnUntraced(function* (
  database: string,
  table: string,
) {
  let n = 0;
  for (const server of [0, 1] as const) {
    yield* send(server, "SYSTEM FLUSH LOGS");
    n += yield* count(
      server,
      `system.query_log WHERE type = 'QueryStart' AND is_initial_query AND current_database = '${database}' AND startsWith(query, 'INSERT INTO ${table} ')`,
    );
  }
  return n;
});

it.live("copies batches only while every server has all rows", () =>
  Effect.gen(function* () {
    const found = yield* shared(
      "copied",
      copySchema +
        "CREATE TABLE sides (id UInt64) ENGINE = ReplicatedMergeTree ORDER BY id;\nCREATE TABLE odd (id UInt64) ENGINE = ReplicatedMergeTree ORDER BY id;\nCREATE MATERIALIZED VIEW to_odd TO odd AS SELECT copies.id AS id FROM copies INNER JOIN sides ON sides.id = copies.id % 2;\n",
    );
    const { at, job, migration } = found;
    yield* at(0, "migrate apply");
    yield* jobFiles(found, "copy");
    yield* jobFiles(found, "none");
    // It has not dropped the view yet, and the new one does not exist.
    yield* migration(
      "20270102000000_later",
      "DROP VIEW to_odd;\nCREATE TABLE later (id UInt64) ENGINE = ReplicatedMergeTree ORDER BY id;\nCREATE MATERIALIZED VIEW to_later TO later AS SELECT id FROM copies;\n",
    );
    const events = (from: number, n: number) =>
      send(
        0,
        `INSERT INTO copied.events SELECT number + ${from} FROM numbers(${n})`,
      );
    const second = (action: string) => send(1, "SYSTEM " + action);
    const stops = Effect.fnUntraced(function* (
      reason: RegExp,
      batches?: number,
    ) {
      const error = yield* Effect.flip(
        job(1, "resume", "copy", 1000, "arrives", batches),
      );
      expect(error).toMatchObject({
        reason: expect.stringMatching(reason),
      });
      expect(error).toMatchObject({
        reason: expect.stringMatching(
          /Then run clickbox backfill resume copy\. It goes on from there/,
        ),
      });
    });
    // It knows that these rows are dropped, but still has them.
    yield* events(0, 5);
    yield* send(1, "SYSTEM SYNC REPLICA copied.events");
    yield* second("STOP REPLICATION QUEUES copied.events");
    yield* send(0, "ALTER TABLE copied.events DROP PARTITION tuple()");
    yield* stops(/replica2 does not have all rows of events yet/);
    expect(yield* count(1, "copied.events")).toBe(5);
    yield* second("START REPLICATION QUEUES copied.events");
    // The same for repeated rows. A plain merge keeps all rows, so it can wait.
    for (let i = 0; i < 2; i++) yield* events(100, 2);
    yield* send(1, "SYSTEM SYNC REPLICA copied.events");
    yield* second("STOP REPLICATION QUEUES copied.events");
    yield* send(0, "OPTIMIZE TABLE copied.events FINAL");
    expect(yield* job(1, "run", "none", 1000, "arrives", 1)).toMatchObject({
      state: "paused",
      completed: 1,
    });
    yield* send(0, "OPTIMIZE TABLE copied.events FINAL DEDUPLICATE");
    yield* stops(/replica2 does not have all rows of events yet/);
    expect(yield* count(1, "copied.events")).toBe(4);
    yield* second("START REPLICATION QUEUES copied.events");
    yield* events(0, 15);

    // This server would copy 15 of 20 rows, and its own check would pass.
    yield* second("STOP FETCHES copied.events");
    yield* events(15, 5);
    yield* stops(
      /has not sent anything, because not every replica has the rows\. Replica replica2 does not have all rows of events yet/,
    );
    yield* second("START FETCHES copied.events");
    // It would also copy rows that the other server has already deleted.
    yield* second("STOP MERGES copied.events");
    yield* send(0, "ALTER TABLE copied.events DELETE WHERE id = 3");
    yield* stops(/Replica replica2 has not finished a mutation of events/);
    expect(yield* phasesOf("copied", "copy")).toEqual([]);
    yield* second("START MERGES copied.events");

    // The view would leave out rows for good, although the copy is complete.
    yield* second("STOP FETCHES copied.sides");
    yield* send(0, "INSERT INTO copied.sides VALUES (1)");
    yield* stops(/replica2 does not have all rows of sides yet/);
    expect(yield* phasesOf("copied", "copy")).toEqual([]);
    yield* second("START FETCHES copied.sides");

    // The batch is inserted, and only its check has to wait.
    for (const [i, table] of (["copies", "odd"] as const).entries()) {
      yield* send(0, `SYSTEM STOP FETCHES copied.${table}`);
      yield* stops(
        new RegExp(
          `Batch ${i} is inserted but not checked yet, because not every replica has the rows\\. Replica replica1 does not have all rows of ${table}`,
        ),
        1,
      );
      expect(yield* phasesOf("copied", "copy")).toEqual([
        ...Array.from({ length: i }, (_, n) => `v2/check/${n} verified`),
        ...Array.from({ length: i + 1 }, (_, n) => [
          `v2/insert/${n} started`,
          `v2/insert/${n} succeeded`,
        ]).flat(),
      ]);
      yield* send(0, `SYSTEM START FETCHES copied.${table}`);
    }

    // Rows that came during a pause. The rows of the last run do not cover them.
    yield* at(0, "backfill pause copy");
    yield* second("STOP FETCHES copied.events");
    yield* events(20, 20);
    yield* at(1, "backfill run copy --ingestion-paused", /Pause requested/);
    yield* stops(/replica2 does not have all rows of events yet/);
    yield* second("START FETCHES copied.events");
    expect(
      yield* at(0, "backfill resume copy --ingestion-paused"),
    ).toMatchObject({ state: "verified", completed: 4 });
    for (const server of [0, 1] as const) {
      expect(yield* at(server, "backfill status copy")).toMatchObject({
        state: "verified",
      });
      expect(yield* count(server, "copied.copies")).toBe(39);
      expect(yield* count(server, "copied.odd")).toBe(19);
    }
    // Four, and one of the job none.
    expect(yield* insertsInto("copied", "copies")).toBe(5);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("never sends a batch again without knowing what became of it", () =>
  Effect.gen(function* () {
    const found = yield* shared("unsure", copySchema);
    const { at, job } = found;
    yield* at(0, "migrate apply");
    yield* send(0, "INSERT INTO unsure.events SELECT number FROM numbers(40)");
    for (const [i, answer] of (
      [
        "lost",
        { noted: "lost", phase: "succeeded" },
        { noted: "never sent", phase: "succeeded" },
      ] as const
    ).entries()) {
      const name = "copy" + i;
      const table = "copies";
      yield* send(0, "TRUNCATE TABLE unsure.copies");
      yield* jobFiles(found, name);
      const before = yield* insertsInto("unsure", table);
      expect(
        yield* Effect.flip(job(0, "run", name, 1000, answer)),
      ).toMatchObject({
        reason: expect.stringMatching(/Unknown outcome for batch 0/),
      });
      const lost = i === 1;
      expect(yield* phasesOf("unsure", name)).toEqual([
        "v2/insert/0 started",
        ...(lost ? ["v2/insert/0 succeeded"] : []),
      ]);
      if (!lost) {
        for (const server of [0, 1] as const)
          for (const action of ["run", "resume"])
            yield* at(
              server,
              `backfill ${action} ${name} --ingestion-paused`,
              /[Uu]ncertain|outcome/,
            );
        expect(yield* insertsInto("unsure", table)).toBe(before + 1);
        // Only the server that got it can prove it.
        yield* at(1, `backfill resolve ${name}`, /Cannot prove INSERT outcome/);
        yield* at(0, `backfill resolve ${name}`);
      }
      expect(
        yield* at(1, `backfill resume ${name} --ingestion-paused`),
      ).toMatchObject({ state: "verified" });
      expect(yield* insertsInto("unsure", table)).toBe(before + 4);
      for (const server of [0, 1] as const)
        expect(yield* count(server, "unsure.copies")).toBe(40);
    }
    // Nobody sent it, and nothing can prove that.
    yield* send(0, "TRUNCATE TABLE unsure.copies");
    for (const [name, answer] of [
      ["unsent", "never sent"],
      ["unstarted", { noted: "lost", phase: "started" }],
    ] as const) {
      yield* jobFiles(found, name);
      yield* Effect.flip(job(0, "run", name, 1000, answer));
      expect(yield* phasesOf("unsure", name)).toEqual(["v2/insert/0 started"]);
      yield* send(0, "SYSTEM FLUSH LOGS");
      for (const action of ["run", "resume", "resolve"])
        yield* at(
          0,
          `backfill ${action} ${name} --ingestion-paused`.replace(
            /(resolve.*) --.*/,
            "$1",
          ),
          /./,
        );
      expect(yield* count(0, "unsure.copies")).toBe(0);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("copies with several workers and runs at once", () =>
  Effect.gen(function* () {
    const found = yield* shared("busy", copySchema);
    const { at, job, url, dir } = found;
    const migrations = join(dir, "migrations");
    yield* at(0, "migrate apply");
    yield* send(0, "INSERT INTO busy.events SELECT number FROM numbers(400)");
    yield* jobFiles(found, "many", { to: 400, concurrency: 4 });
    yield* send(1, "SYSTEM STOP FETCHES busy.copies");
    // Every worker stops at the same replica, and only once.
    const began = Date.now();
    yield* Effect.flip(job(0, "run", "many", 3000));
    expect(Date.now() - began).toBeLessThan(12_000);
    const open = (yield* phasesOf("busy", "many")).filter((p) =>
      p.endsWith("succeeded"),
    ).length;
    expect(open).toBeGreaterThan(0);
    expect(open).toBeLessThanOrEqual(4);
    yield* send(1, "SYSTEM START FETCHES busy.copies");
    // Two processes, each with its own server.
    const both = yield* Effect.all(
      ([0, 1] as const).map((server) =>
        Effect.result(
          run(
            [
              process.execPath,
              cli,
              ..."backfill run many --ingestion-paused".split(" "),
              migrations,
            ],
            url(server),
            undefined,
            dir,
          ),
        ),
      ),
      { concurrency: 2 },
    );
    for (const result of both)
      if (result._tag === "Failure")
        expect(String(result.failure)).toMatch(
          /Another run|Uncertain|no outcome|outcome of/i,
        );
    expect(
      yield* at(1, "backfill resume many --ingestion-paused"),
    ).toMatchObject({ state: "verified", completed: 40 });
    expect(yield* insertsInto("busy", "copies")).toBe(40);
    for (const server of [0, 1] as const)
      expect(yield* count(server, "busy.copies")).toBe(400);

    // One run writes a batch after another one has read the history. So the
    // other one only sees it in the row that all servers confirm.
    yield* send(0, "TRUNCATE TABLE busy.copies");
    yield* jobFiles(found, "raced");
    expect(
      yield* Effect.flip(
        job(0, "run", "raced", 60_000, {
          first: Effect.asVoid(
            at(1, "backfill run raced --ingestion-paused --batches 1"),
          ),
          phase: "started",
        }),
      ),
    ).toMatchObject({
      reason: expect.stringMatching(
        /Another run is or was working on this backfill\. This batch was not sent/,
      ),
    });
    expect(
      yield* at(0, "backfill resume raced --ingestion-paused"),
    ).toMatchObject({ state: "verified", completed: 4 });
    expect(yield* insertsInto("busy", "copies")).toBe(44);

    // A replica that comes during a run has not confirmed any row so far.
    yield* send(0, "TRUNCATE TABLE busy.copies");
    yield* jobFiles(found, "grown", { to: 400 });
    const error = yield* Effect.flip(
      job(0, "run", "grown", 60_000, {
        after: send(
          1,
          "CREATE DATABASE IF NOT EXISTS busier ENGINE = Replicated('/clickbox/busy', '1', 'third')",
        ),
      }),
    );
    expect(error).toMatchObject({
      reason: expect.stringMatching(/Unknown outcome for batch 0/),
    });
    yield* send(1, "DROP DATABASE busier SYNC");
    yield* send(0, "SYSTEM FLUSH LOGS");
    yield* at(0, "backfill resolve grown");
    yield* at(1, "backfill resume grown --ingestion-paused");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("refuses jobs whose rows depend on the server", () =>
  Effect.gen(function* () {
    const found = yield* shared(
      "choosy",
      copySchema.replace("(id UInt64)", "(id UInt64, at DateTime)"),
    );
    const { at } = found;
    yield* at(0, "migrate apply");
    yield* send(
      0,
      "INSERT INTO choosy.events SELECT number, now() FROM numbers(9)",
    );
    yield* send(
      0,
      "CREATE TABLE choosy.beside (id UInt64) ENGINE = MergeTree ORDER BY id",
    );
    for (const [name, files, reason] of [
      [
        "host",
        { verify: "hostName() != ''" },
        /verify\.sql uses function hostName/,
      ],
      [
        "lookup",
        { select: "dictGet('d', 'v', id)" },
        /backfill\.sql uses function dictGet/,
      ],
      [
        "member",
        { verify: "0 NOT IN beside" },
        /verify\.sql has beside after IN, which can be a table or a column/,
      ],
      [
        "plain",
        { verify: "(SELECT count() FROM beside) = 0" },
        /beside uses MergeTree, so only one server has the rows/,
      ],
    ] as const) {
      yield* jobFiles(found, name, files);
      yield* at(1, `backfill run ${name} --ingestion-paused`, reason);
      yield* at(1, `backfill status ${name}`);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("lets a migration wait until every server has a backfill", () =>
  Effect.gen(function* () {
    const found = yield* shared(
      "released",
      copySchema +
        "CREATE TABLE odd (id UInt64) ENGINE = ReplicatedMergeTree ORDER BY id;\nCREATE MATERIALIZED VIEW to_odd TO odd AS SELECT id FROM copies WHERE id % 2 = 1;\n",
    );
    const { at, job, apply, migration, fs, dir } = found;
    yield* at(0, "migrate apply");
    yield* jobFiles(found, "copy");
    yield* send(
      0,
      "INSERT INTO released.events SELECT number FROM numbers(40)",
    );
    // The view fills its table with the job, and is gone before the check.
    yield* migration(
      "20270102000000_later",
      "ALTER TABLE events ADD COLUMN extra String;\nDROP VIEW to_odd;\n",
    );
    yield* migration("20270103000000_after", "DROP TABLE events;\n");
    yield* fs.writeFileString(
      join(dir, "migrations", "20270103000000_after", "requires.json"),
      JSON.stringify({ backfill: "copy" }),
    );
    const stops = Effect.fnUntraced(function* (reason: RegExp) {
      const { token } = yield* at(0, "migrate plan");
      expect(yield* Effect.flip(apply(1000, "arrives", token))).toMatchObject({
        reason: expect.stringMatching(reason),
      });
      expect(yield* count(0, "released.events")).toBe(40);
      // No attempt is open.
      expect(yield* at(1, "migrate status")).toMatchObject({ pending: 1 });
      expect(yield* at(1, "migrate status")).not.toHaveProperty("blocked");
    });
    expect(yield* at(0, "backfill run copy --ingestion-paused")).toMatchObject({
      state: "verified",
    });
    yield* stops(
      /^2 statements applied\. Waiting for verified backfill\. Reverify with clickbox backfill reverify copy/,
    );

    // The last server to answer lacks rows, so its check would count too few.
    const fetches = (action: "STOP" | "START", table: string) =>
      send(1, `SYSTEM ${action} FETCHES released.${table}`);
    yield* fetches("STOP", "copies");
    yield* send(0, "INSERT INTO released.copies VALUES (1000)");
    const before = yield* phasesOf("released", "copy");
    expect(yield* Effect.flip(job(1, "reverify", "copy", 1000))).toMatchObject({
      reason: expect.stringMatching(
        /replica2 does not have all rows of copies yet.* Then run clickbox backfill reverify copy --ingestion-paused\. It inserts nothing\./,
      ),
    });
    expect(yield* phasesOf("released", "copy")).toEqual(before);
    yield* fetches("START", "copies");
    expect(
      yield* at(1, "backfill reverify copy --ingestion-paused"),
    ).toMatchObject({ state: "verified" });
    expect(yield* insertsInto("released", "copies")).toBe(4);

    // Verified, but a server that was away does not have everything.
    for (const table of ["copies", "odd"]) {
      yield* fetches("STOP", table);
      yield* send(0, `INSERT INTO released.${table} VALUES (1001)`);
      yield* stops(
        new RegExp(
          `^0 statements applied\\. Backfill copy is verified, but not every replica has the rows\\. Replica replica2 does not have all rows of ${table} yet.* Then run migrate apply again\\.$`,
        ),
      );
      yield* fetches("START", table);
    }
    const { token } = yield* at(1, "migrate plan");
    yield* at(1, "migrate apply --confirm " + token);
    for (const server of [0, 1] as const) {
      expect(yield* at(server, "migrate status")).toMatchObject({ pending: 0 });
      expect(yield* count(server, "released.copies")).toBe(42);
      expect(yield* count(server, "released.odd")).toBe(21);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("sends a seed only once its views can read all rows", () =>
  Effect.gen(function* () {
    const { at, apply, migration } = yield* shared(
      "joined",
      copySchema +
        "CREATE TABLE sides (id UInt64) ENGINE = ReplicatedMergeTree ORDER BY id;\nCREATE MATERIALIZED VIEW to_copies TO copies AS SELECT events.id AS id FROM events INNER JOIN sides ON sides.id = events.id;\n",
    );
    yield* at(0, "migrate apply");
    yield* migration(
      "20270102000000_seed",
      "INSERT INTO events VALUES (1), (2);\n",
    );
    // This server would write no rows through the view, without an error.
    yield* send(0, "SYSTEM STOP FETCHES joined.sides");
    yield* send(1, "INSERT INTO joined.sides VALUES (1), (2)");
    expect(yield* Effect.flip(apply(1000))).toMatchObject({
      _tag: "InvalidMigration",
      reason: expect.stringMatching(
        /^This INSERT was not sent, because not every replica has the rows\. Replica replica1 does not have all rows of sides yet.* Then run migrate apply again\.$/,
      ),
    });
    const status = yield* at(1, "migrate status");
    expect(status).toMatchObject({ pending: 1 });
    expect(status).not.toHaveProperty("blocked");
    expect(yield* insertsInto("joined", "events")).toBe(0);
    yield* send(0, "SYSTEM START FETCHES joined.sides");
    // Rows of this wait can be missing. They never stand for a statement.
    for (const phase of ["started", "failed"])
      for (const noted of ["never sent", "lost"] as const) {
        expect(yield* Effect.flip(apply(1000, { noted, phase }))).toMatchObject(
          {
            reason: expect.stringMatching(
              /^This INSERT was not sent, because Clickbox could not confirm a row of the history\./,
            ),
          },
        );
        const status = yield* at(1, "migrate status");
        expect(status).toMatchObject({ pending: 1 });
        expect(status).not.toHaveProperty("blocked");
        expect(status.statements.at(-1)).not.toHaveProperty("rejected");
      }
    expect(yield* insertsInto("joined", "events")).toBe(0);
    yield* at(0, "migrate apply");
    for (const server of [0, 1] as const)
      for (const table of ["events", "copies"])
        expect(yield* count(server, "joined." + table)).toBe(2);
    expect(yield* insertsInto("joined", "events")).toBe(1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("fills a view, and starts a new history of backfills", () =>
  Effect.gen(function* () {
    const found = yield* shared(
      "filled",
      "CREATE TABLE events (id UInt64, day Date, kind String, n UInt64) ENGINE = ReplicatedMergeTree ORDER BY id;\n",
    );
    const { at, migration, fs, dir } = found;
    // A history of its own, which somebody created without a replicated engine.
    yield* fs.writeFileString(
      join(dir, "clickbox.config.ts"),
      'export default { journal: "shared.filled" };\n',
    );
    yield* at(0, "migrate apply");
    const history = "shared.filled_backfills";
    yield* send(
      0,
      `CREATE TABLE ${history} (project UUID, database_name String DEFAULT currentDatabase(), path String, digest String, attempt String, phase String, recorded_at DateTime64(3) DEFAULT now64(3), checksum_version UInt8 DEFAULT 1, query_id String ALIAS attempt, duration_ms Nullable(UInt64), table_ids String) ENGINE = MergeTree ORDER BY (project, database_name, path, attempt)`,
    );
    yield* send(
      0,
      "INSERT INTO filled.events SELECT number, toDate('2026-01-01') + number % 6, if(number % 3 = 0, 'a', 'b'), 1 FROM numbers(60)",
    );
    yield* migration(
      "20270102000000_views",
      `CREATE TABLE totals (day Date, n UInt64) ENGINE = ReplicatedSummingMergeTree ORDER BY day;
CREATE MATERIALIZED VIEW to_totals TO totals AS SELECT day, sum(n) AS n FROM events WHERE kind = 'a' GROUP BY day;
CREATE TABLE counts (id UInt64, n UInt64) ENGINE = ReplicatedMergeTree ORDER BY id;
CREATE MATERIALIZED VIEW to_counts TO counts AS SELECT id, count() AS n FROM events GROUP BY id;
`,
    );
    yield* at(1, "migrate apply");
    yield* at(
      0,
      "backfill create totals --view to_totals --from 2026-01-01 --to 2026-01-07 --batch-size 2",
    );
    yield* at(
      0,
      "backfill create counts --view to_counts --from 0 --to 60 --batch-size 20 --concurrency 3",
    );
    const plain =
      /shared\.filled_backfills is not replicated, so each server has rows of its own\. .*RENAME TABLE shared\.filled_backfills TO shared\.filled_backfills_old/;
    for (const action of ["run", "resume", "pause"])
      yield* at(
        1,
        `backfill ${action} totals` +
          (action === "pause" ? "" : " --ingestion-paused"),
        plain,
      );
    yield* migration(
      "20270103000000_gated",
      "ALTER TABLE events ADD COLUMN extra String;\n",
    );
    yield* fs.writeFileString(
      join(dir, "migrations", "20270103000000_gated", "requires.json"),
      JSON.stringify({ backfill: "totals" }),
    );
    yield* at(1, "migrate apply", plain);
    const renew = Effect.gen(function* () {
      yield* send(0, `RENAME TABLE ${history} TO ${history}_old`);
      yield* send(
        0,
        `CREATE TABLE ${history} AS ${history}_old ENGINE = ReplicatedMergeTree ORDER BY (project, database_name, path, attempt)`,
      );
    });
    yield* renew;
    expect(
      yield* at(0, "backfill run totals --ingestion-paused --batches 1"),
    ).toMatchObject({ state: "paused", completed: 1 });
    expect(
      yield* at(1, "backfill resume totals --ingestion-paused"),
    ).toMatchObject({ state: "verified", completed: 3 });
    expect(
      yield* at(1, "backfill run counts --ingestion-paused"),
    ).toMatchObject({ state: "verified", completed: 3 });
    for (const server of [0, 1] as const) {
      expect(
        yield* rows(
          server,
          "SELECT toString(sum(n)) AS n FROM filled.totals UNION ALL SELECT toString(sum(n)) FROM filled.counts",
        ),
      ).toEqual(expect.arrayContaining([{ n: "20" }, { n: "60" }]));
    }
    // As the guide says, a verified job can move to another history.
    yield* send(0, `DROP TABLE ${history}_old SYNC`);
    yield* renew;
    yield* at(
      0,
      "backfill run totals --ingestion-paused",
      /Use an empty isolated destination/,
    );
    // A migration does not know either that the job was verified.
    yield* at(
      1,
      "migrate apply",
      /0 statements applied\. Waiting for verified backfill\. Run clickbox backfill plan totals/,
    );
    yield* send(
      0,
      `INSERT INTO ${history} SELECT * FROM ${history}_old WHERE database_name = 'filled' AND startsWith(path, 'totals/')`,
    );
    for (const server of [0, 1] as const)
      expect(yield* at(server, "backfill status totals")).toMatchObject({
        state: "verified",
      });
    yield* at(1, "migrate apply");
    expect(yield* columnsOf(0, "filled.events")).toBe("id,day,kind,n,extra");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("changes the type of stored values on every server", () =>
  Effect.gen(function* () {
    const { at, text, migration, apply } = yield* shared(
      "widened",
      "CREATE TABLE events (id UInt64, n UInt8) ENGINE = ReplicatedMergeTree ORDER BY id;\n",
    );
    yield* at(0, "migrate apply");
    const run = (sql: string, server: 0 | 1 = 0) =>
      send(server, sql, "widened");
    const second = (action: "STOP" | "START") =>
      Effect.forEach(["MERGES", "FETCHES"], (what) =>
        run(`SYSTEM ${action} ${what} events`, 1),
      );
    // The query of the recovery guide.
    const types = (server: 0 | 1) =>
      Effect.map(
        rows<{ type: string }>(
          server,
          "SELECT DISTINCT type FROM system.parts_columns WHERE database = 'widened' AND table = 'events' AND active AND column = 'n'",
        ),
        (found) => found.map((row) => row.type),
      );
    const both = Effect.fnUntraced(function* (type: string) {
      for (const server of [0, 1] as const)
        expect(yield* types(server)).toEqual([type]);
    });
    yield* run(
      "INSERT INTO events SELECT number, 1 FROM numbers(1000) SETTINGS insert_quorum = 2",
    );
    const widen = Effect.fnUntraced(function* (
      type: "UInt16" | "UInt32" | "UInt64",
    ) {
      yield* migration(
        `2027${{ UInt16: "01", UInt32: "02", UInt64: "03" }[type]}01000000_widen`,
        `ALTER TABLE events MODIFY COLUMN n ${type};\n`,
      );
      return (yield* at(0, "migrate plan")).confirmation as string;
    });

    // Its answer is lost while the second server still works.
    const lost = yield* widen("UInt16");
    yield* second("STOP");
    expect(yield* Effect.flip(apply(1000, "lost", lost))).toMatchObject({
      _tag: "ExecutionUncertain",
      reason: expect.stringMatching(
        /replica2 is still changing.*system\.mutations/,
      ),
    });
    const { attempt } = yield* at(1, "migrate status");
    yield* at(0, "migrate resolve " + attempt, /replica2 is still changing/);
    expect(yield* types(1)).toEqual(["UInt8"]);
    yield* second("START");
    yield* waitFor(at(1, "migrate apply"));
    yield* both("UInt16");
    expect(yield* sentTimes("widened", "MODIFY COLUMN `n` UInt16")).toBe(1);

    // Somebody kills it. The first server has finished, so it alone looks right.
    const killed = yield* widen("UInt32");
    yield* second("STOP");
    const gone = /Keeper no longer has the mutation.*#a-stopped-change/s;
    expect(
      yield* Effect.flip(
        apply(
          1000,
          {
            after: run(
              "KILL MUTATION WHERE database = 'widened' AND NOT is_done SYNC",
              1,
            ),
          },
          killed,
        ),
      ),
    ).toMatchObject({
      _tag: "ExecutionUncertain",
      reason: expect.stringMatching(gone),
    });
    // Without this, it could still fetch the part that the first one has made.
    yield* run("SYSTEM START MERGES events", 1);
    const stopped = (yield* at(1, "migrate status")).attempt;
    for (const server of [0, 1] as const)
      yield* at(server, "migrate resolve " + stopped, gone);
    expect([yield* types(0), yield* types(1)]).toEqual([
      ["UInt32"],
      ["UInt16"],
    ]);
    yield* second("START");
    yield* run(
      "OPTIMIZE TABLE events FINAL SETTINGS optimize_skip_merged_partitions = 0, optimize_throw_if_noop = 1, alter_sync = 2",
    );
    yield* both("UInt32");
    yield* at(1, `migrate resolve ${stopped} --repaired`);
    expect((yield* text(0, "migrate status")).stdout).toMatch(
      /recorded with --repaired/,
    );
    expect(yield* sentTimes("widened", "MODIFY COLUMN `n` UInt32")).toBe(1);

    // Without any trouble.
    const last = yield* widen("UInt64");
    yield* at(1, "migrate apply --confirm " + last);
    yield* both("UInt64");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("does not call a correction done after its mutation was killed", () =>
  Effect.gen(function* () {
    const { at, correct, dir, fs } = yield* shared("corrected", events);
    yield* fs.makeDirectory(join(dir, "schema"), { recursive: true });
    yield* fs.writeFileString(join(dir, "schema/events.sql"), events);
    const run = (sql: string, server: 0 | 1 = 0) =>
      send(server, sql, "corrected");
    yield* at(0, "migrate apply");
    for (const [action, preview] of [
      ["schema-restore", "schema restore --allow-destructive"],
      ["schema-push", "schema push --allow-destructive"],
    ] as const) {
      yield* run("ALTER TABLE events ADD COLUMN extra String DEFAULT 'x'");
      yield* run("ALTER TABLE events ADD COLUMN other String");
      yield* run(
        "INSERT INTO events (id, extra) SETTINGS insert_quorum = 2 VALUES (1, 'a')",
      );
      yield* run("SYSTEM SYNC REPLICA events", 1);
      const { confirmation } = yield* at(0, preview);
      for (const what of ["MERGES", "FETCHES"])
        yield* run(`SYSTEM STOP ${what} events`, 1);
      // Finished on the first server, and then nobody can find it any more.
      const error = yield* Effect.flip(
        correct(
          action,
          1500,
          {
            after: run(
              "KILL MUTATION WHERE database = 'corrected' AND table = 'events' SYNC",
              1,
            ),
          },
          confirmation,
        ),
      );
      const reason = String((error as { reason?: string }).reason);
      expect(reason).toMatch(/Look at replica2 first.*not proven/);
      expect(reason).toMatch(/recovery#a-stopped-change-of-a-replicated-table/);
      expect(reason).toMatch(
        /first of 2 statements\. No later statement was sent/,
      );
      expect(reason).not.toMatch(/--repaired|migrate resolve|migrate apply/);
      for (const what of ["MERGES", "FETCHES"])
        yield* run(`SYSTEM START ${what} events`, 1);
      // The repair of the guide, and then the statement that was not sent.
      yield* run(
        "OPTIMIZE TABLE events FINAL SETTINGS optimize_skip_merged_partitions = 0, optimize_throw_if_noop = 1, alter_sync = 2",
      );
      const again = yield* at(0, preview);
      yield* at(0, `${preview} --confirm ${again.confirmation}`);
      for (const server of [0, 1] as const)
        expect((yield* at(server, "schema diff")).changes).toEqual([]);
    }
    expect(yield* sentTimes("corrected", "DROP COLUMN extra")).toBe(2);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("refuses --repaired for every other attempt", () =>
  Effect.gen(function* () {
    const { at, migration, apply } = yield* shared("unrepaired", events);
    yield* at(0, "migrate apply");
    const refused = Effect.fnUntraced(function* (reason: RegExp) {
      const { attempt } = yield* at(0, "migrate status");
      yield* at(1, `migrate resolve ${attempt} --repaired`, reason);
      expect((yield* at(0, "migrate status")).attempt).toBe(attempt);
      return attempt as string;
    });
    const queue = (action: "STOP" | "START") =>
      send(1, `SYSTEM ${action} REPLICATION QUEUES unrepaired.events`);
    const other = /only for a change of a replicated table that also changes/;
    // A change without a mutation.
    yield* migration(
      "20261202000000_note",
      "ALTER TABLE events ADD COLUMN note String;\n",
    );
    yield* queue("STOP");
    yield* Effect.flip(apply(1000));
    yield* refused(other);
    yield* queue("START");
    yield* waitFor(at(0, "migrate apply"));
    // One whose mutation is still there.
    yield* migration(
      "20261203000000_drop",
      "ALTER TABLE events DROP COLUMN old;\n",
    );
    yield* send(
      0,
      "INSERT INTO unrepaired.events (id) SETTINGS insert_quorum = 2 VALUES (1)",
    );
    const { confirmation } = yield* at(0, "migrate plan");
    for (const what of ["MERGES", "FETCHES"])
      yield* send(1, `SYSTEM STOP ${what} unrepaired.events`);
    yield* Effect.flip(apply(1000, "arrives", confirmation));
    yield* refused(/replica2 is still changing the stored parts/);
    for (const what of ["MERGES", "FETCHES"])
      yield* send(1, `SYSTEM START ${what} unrepaired.events`);
    yield* send(1, "SYSTEM SYNC REPLICA unrepaired.events");
    const { attempt } = yield* at(0, "migrate status");
    yield* waitFor(
      at(
        1,
        `migrate resolve ${attempt} --repaired`,
        /Keeper still shows what happened to its mutation/,
      ),
    );
    yield* at(0, "migrate apply");
    // One that never arrived.
    yield* migration(
      "20261204000000_drop",
      "ALTER TABLE events DROP COLUMN note;\n",
    );
    const next = yield* at(0, "migrate plan");
    yield* Effect.flip(apply(1000, "never sent", next.confirmation));
    yield* refused(/Keeper still shows what happened to its mutation/);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// In this process, so it needs a real clock.
it.live("sends nothing to a table that somebody replaced", () =>
  Effect.gen(function* () {
    const { at, migration, url, text } = yield* shared("another", events);
    yield* at(0, "migrate apply");
    yield* migration(
      "20261202000000_drop",
      "ALTER TABLE events DROP COLUMN old;\n",
    );
    const { confirmation } = yield* at(0, "migrate plan");
    // After the last journal entry before the statement.
    yield* held(
      url(0),
      [
        [
          /_drop[^]*"phase":"started"/,
          Effect.forEach(
            [
              "DROP TABLE another.events SYNC",
              events.replace("events", "another.events"),
              "INSERT INTO another.events VALUES (1, 'a')",
            ],
            (sql) => send(0, sql),
          ),
        ],
      ],
      (slow) =>
        text(slow, "migrate apply --confirm " + confirmation).pipe(
          Effect.map(({ stdout, stderr }) =>
            expect(stdout + stderr).toMatch(
              /events was replaced after approval.* This statement was not sent/,
            ),
          ),
        ),
    );
    expect(yield* sentTimes("another", "DROP COLUMN")).toBe(0);
    const status = yield* at(1, "migrate status");
    expect(status.blocked).toBeUndefined();
    expect(status.pending).toBe(1);
    expect(yield* columnsOf(1, "another.events")).toBe("id,old");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// Runs adopt in this process and loses the answer of its journal write. Returns
// the write, which then arrives whenever the test sends it.
const lostBaseline = (url: string, migrations: string) =>
  Effect.gen(function* () {
    const real = yield* Database;
    const sent: Effect.Effect<void, DatabaseError>[] = [];
    const broken = (db: DatabaseShape): DatabaseShape => ({
      ...db,
      withSettings: (more) => broken(db.withSettings!(more)),
      append: (table, event) =>
        Effect.suspend(() => {
          sent.push(db.append(table, event));
          return Effect.fail(
            new DatabaseError({
              operation: "command",
              cause: new Error("socket hang up"),
            }),
          );
        }),
    });
    const error = yield* Effect.flip(
      adopt(migrations, true, []).pipe(
        Effect.provideService(Database, broken(real)),
      ),
    );
    expect(error).toMatchObject({
      reason: expect.stringMatching(
        /Not every replica confirmed the baseline.*run migrate adopt --apply again/,
      ),
    });
    expect(sent).toHaveLength(1);
    return sent[0]!;
  }).pipe(
    Effect.provideService(JournalName, "shared.migrations"),
    Effect.provide(
      Database.connection(undefined, "apply").pipe(
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({ CLICKBOX_URL: url }),
          ),
        ),
      ),
    ),
  );

it.live("records existing tables, and changes made by hand", () =>
  Effect.gen(function* () {
    const { at, text, url, dir, fs } = yield* shared("taken", "");
    const migrations = join(dir, "migrations");
    const files = Effect.map(fs.readDirectory(migrations), (all) =>
      all.filter((name) => /^\d/.test(name)).toSorted(),
    );
    yield* fs.remove(migrations, { recursive: true });
    const run = (sql: string) => send(0, sql, "taken");
    const queue = (action: "STOP" | "START") =>
      send(1, `SYSTEM ${action} REPLICATION QUEUES taken.events`);
    for (const sql of [
      events,
      "CREATE TABLE totals (id UInt64, n UInt64) ENGINE = ReplicatedSummingMergeTree ORDER BY id",
      "CREATE MATERIALIZED VIEW to_totals TO totals AS SELECT id, count() AS n FROM events GROUP BY id",
    ])
      yield* run(sql);
    for (const server of [0, 1] as const)
      for (const sql of [
        "CREATE USER adopter IDENTIFIED BY 'clickbox'",
        "GRANT SHOW, SELECT ON taken.* TO adopter",
        "GRANT CREATE TABLE, INSERT, SELECT, SHOW ON shared.* TO adopter",
        "GRANT SELECT ON system.clusters TO adopter",
        "GRANT SELECT ON system.database_replicas TO adopter",
        "GRANT SELECT ON system.replicas TO adopter",
      ])
        yield* send(server, sql);
    const recorded = count(
      0,
      "merge('shared', '^migrations$') WHERE database_name = 'taken'",
    );

    // The second server has run the whole DDL log and still shows old columns.
    yield* queue("STOP");
    yield* run("ALTER TABLE events ADD COLUMN note String");
    expect(yield* columnsOf(1, "taken.events")).toBe("id,old");
    const behind = /replica2 still has an older definition of events/;
    const early = yield* text(1, "migrate adopt");
    expect(early).toMatchObject({ exitCode: 0 });
    expect(early.stderr).toMatch(/migrate adopt --apply would stop\. /);
    expect(early.stderr).toMatch(behind);
    // That export has the old columns, and its own server agrees with it.
    for (const server of [0, 1] as const)
      yield* at(server, "migrate adopt --apply", behind);
    yield* queue("START");
    yield* waitFor(
      Effect.filterOrFail(
        columnsOf(1, "taken.events"),
        (found) => found === "id,old,note",
      ),
    );
    yield* at(1, "migrate adopt --apply", /events/);

    yield* fs.remove(migrations, { recursive: true });
    yield* fs.remove(join(dir, "schema"), { recursive: true });
    const missing = /GRANT SELECT ON system\.zookeeper TO/;
    const preview = yield* text(1, "migrate adopt", "adopter");
    expect(preview).toMatchObject({ exitCode: 0 });
    expect(preview.stderr).toMatch(missing);
    yield* at(1, "migrate adopt --apply", missing, "adopter");
    for (const server of [0, 1] as const)
      yield* send(server, "GRANT SELECT ON system.zookeeper TO adopter");

    // Nobody knows whether the first row arrives, so the second run looks and
    // records the baseline again. Both rows state the same.
    const first = yield* lostBaseline(url(0), migrations);
    expect(yield* recorded).toBe(0);
    const { objects } = yield* at(
      1,
      "migrate adopt --apply",
      undefined,
      "adopter",
    );
    expect(objects).toHaveLength(3);
    const clean = Effect.gen(function* () {
      for (const server of [0, 1] as const) {
        const { pending, blocked } = yield* at(server, "migrate status");
        expect({ pending, blocked }).toEqual({
          pending: 0,
          blocked: undefined,
        });
        expect((yield* at(server, "schema diff")).changes).toEqual([]);
      }
    });
    yield* clean;

    // Somebody replaces a table, and accept records the new one.
    yield* run("DROP TABLE totals SYNC");
    yield* run(
      "CREATE TABLE totals (id UInt64, n UInt64) ENGINE = ReplicatedSummingMergeTree ORDER BY id",
    );
    yield* at(1, "schema diff", /"change":\s*"replaced"/);
    const accept = Effect.fnUntraced(function* (server: 0 | 1, flags = "") {
      const { confirmation } = yield* at(server, "schema accept" + flags);
      return yield* at(
        server,
        `schema accept${flags} --confirm ${confirmation}`,
      );
    });
    yield* accept(1);
    yield* clean;
    expect(yield* recorded).toBe(2);
    // Only now the first row arrives, with the identity of the old table.
    yield* first;
    expect(yield* recorded).toBe(3);
    yield* clean;
    yield* at(0, "migrate adopt --apply", /migration history|already/);

    // Changes that somebody made on the other server.
    yield* send(
      1,
      "ALTER TABLE taken.events ADD COLUMN extra UInt64 DEFAULT 7",
    );
    yield* send(
      1,
      "ALTER TABLE taken.events MODIFY SETTING max_parts_in_total = 5000",
    );
    yield* send(1, "SYSTEM SYNC DATABASE REPLICA taken");
    yield* send(0, "SYSTEM SYNC DATABASE REPLICA taken");
    yield* send(0, "SYSTEM SYNC REPLICA taken.events");
    const accepted = yield* accept(0);
    expect(accepted.sql.join()).toMatch(/extra/);
    expect(accepted.sql.join()).toMatch(/max_parts_in_total/);
    yield* clean;

    // A server that is behind does not write or record anything.
    const before = yield* files;
    const history = yield* recorded;
    yield* queue("STOP");
    yield* run("ALTER TABLE events ADD COLUMN last UInt32");
    const { stderr } = yield* text(1, "schema accept");
    expect(stderr).toMatch(/schema accept --confirm would stop\. /);
    expect(stderr).toMatch(behind);
    const { confirmation } = yield* at(0, "schema accept");
    yield* at(0, "schema accept --confirm " + confirmation, behind);
    yield* at(1, "schema accept --confirm any", behind);
    expect(yield* files).toEqual(before);
    expect(yield* recorded).toBe(history);
    yield* queue("START");
    yield* waitFor(at(0, "schema accept --confirm " + confirmation));
    yield* send(1, "SYSTEM SYNC REPLICA taken.events");
    yield* clean;

    // A new type counts once every replica has changed its parts.
    for (const what of ["MERGES", "FETCHES"])
      yield* send(1, `SYSTEM STOP ${what} taken.events`);
    yield* run(
      "INSERT INTO events (id) SELECT number FROM numbers(10) SETTINGS insert_quorum = 1",
    );
    yield* run(
      "ALTER TABLE events MODIFY COLUMN last UInt64 SETTINGS mutations_sync = 1",
    );
    const widen = "schema accept --allow-rewrite";
    const token = (yield* at(0, widen)).confirmation;
    yield* at(
      0,
      `${widen} --confirm ${token}`,
      /Not every replica .*replica2 is still changing/,
    );
    for (const what of ["MERGES", "FETCHES"])
      yield* send(1, `SYSTEM START ${what} taken.events`);
    yield* waitFor(at(0, `${widen} --confirm ${token}`));
    yield* clean;
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("records on all servers that a view with its own rows is gone", () =>
  Effect.gen(function* () {
    const { at, dir, fs } = yield* shared("gone", "");
    const migrations = join(dir, "migrations");
    yield* fs.remove(migrations, { recursive: true });
    // Only a database with one replica can have such a view.
    yield* send(1, "DROP DATABASE gone SYNC");
    yield* send(0, events, "gone");
    yield* send(
      0,
      "CREATE MATERIALIZED VIEW counts ENGINE = SummingMergeTree ORDER BY id AS SELECT id, count() AS n FROM events GROUP BY id",
      "gone",
    );
    yield* at(0, "migrate adopt");
    yield* at(0, "migrate adopt --apply");
    yield* replica(1, "gone");
    yield* send(1, "SYSTEM SYNC DATABASE REPLICA gone");
    yield* send(0, "DROP VIEW gone.counts SYNC");
    const flags = " --drop-view counts --allow-destructive";
    yield* at(
      0,
      "schema accept" + flags,
      /looks at one server only.*migrate generate --drop-view counts/,
    );
    yield* fs.remove(join(dir, "schema", "counts.sql"));
    yield* at(0, "migrate generate gone" + flags);
    const { confirmation } = yield* at(1, "migrate plan");
    yield* at(1, "migrate apply --confirm " + confirmation);
    for (const server of [0, 1] as const) {
      expect((yield* at(server, "migrate status")).pending).toBe(0);
      expect((yield* at(server, "schema diff")).changes).toEqual([]);
    }
    expect(yield* sentTimes("gone", "DROP VIEW")).toBe(1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// Creating the journal is a statement in the DDL log that this command watches.
it.live("records existing tables in a journal next to them", () =>
  Effect.gen(function* () {
    const { at, dir, fs, migration } = yield* shared("beside", "");
    yield* fs.writeFileString(
      join(dir, "clickbox.config.ts"),
      'export default { journal: "beside.migrations" };\n',
    );
    yield* fs.remove(join(dir, "migrations"), { recursive: true });
    yield* send(0, events, "beside");
    yield* send(1, "SYSTEM SYNC DATABASE REPLICA beside");
    yield* at(1, "migrate adopt");
    expect((yield* at(1, "migrate adopt --apply")).recorded).toBe(true);
    expect(yield* count(0, "beside.migrations")).toBe(1);
    expect((yield* at(0, "schema diff")).changes).toEqual([]);

    // Somebody else uses the old name of a table, and is not done with an ALTER.
    yield* migration(
      new Date(Date.now() + 1000)
        .toISOString()
        .replace(/\D/g, "")
        .slice(0, 14) + "_rename",
      "RENAME TABLE events TO kept;\nCREATE VIEW ids AS SELECT id FROM kept;\n",
    );
    const { confirmation } = yield* at(0, "migrate plan");
    yield* at(0, "migrate apply --confirm " + confirmation);
    yield* send(0, events, "beside");
    yield* send(1, "SYSTEM STOP REPLICATION QUEUES beside.events");
    yield* send(0, "ALTER TABLE beside.events ADD COLUMN note String");
    yield* send(
      0,
      "CREATE OR REPLACE VIEW ids AS SELECT id, old FROM kept",
      "beside",
    );
    const accept = yield* at(0, "schema accept");
    yield* at(0, "schema accept --confirm " + accept.confirmation);
    for (const server of [0, 1] as const) {
      expect((yield* at(server, "schema diff")).changes).toEqual([]);
      expect((yield* at(server, "migrate status")).pending).toBe(0);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("finds out what became of a statement without an answer", () =>
  Effect.gen(function* () {
    const { at, migration, apply } = yield* shared(
      "unanswered",
      events +
        `CREATE TABLE IF NOT EXISTS sums (id UInt64, n UInt64 DEFAULT id + 1, d Decimal(9, 2)) ENGINE = ReplicatedSummingMergeTree(n) PARTITION BY id % 4 ORDER BY id TTL toDateTime(id) + INTERVAL 200 YEAR;
CREATE MATERIALIZED VIEW to_sums TO sums AS WITH 1 AS one SELECT e.id, one AS n FROM events AS e;
CREATE VIEW both AS SELECT * FROM events WHERE id IN (SELECT id FROM sums);
CREATE OR REPLACE VIEW both AS SELECT id, 'it''s' AS x FROM events;
CREATE DICTIONARY names (id UInt64, n UInt64 DEFAULT 0) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'sums')) LAYOUT(FLAT()) LIFETIME(MIN 0 MAX 10);
`,
    );
    // The DDL log shows that these ran.
    const { confirmation } = yield* at(0, "migrate plan");
    expect(yield* apply(20_000, "lost", confirmation)).toHaveLength(6);
    expect(yield* sentTimes("unanswered", "CREATE TABLE events")).toBe(1);
    yield* migration(
      "20261202000000_note",
      "ALTER TABLE events ADD COLUMN note String;\n",
    );
    expect(yield* apply(20_000, "lost")).toHaveLength(1);
    expect(yield* sentTimes("unanswered", "ADD COLUMN `note`")).toBe(1);

    // This request may still arrive, and nothing in the log rules that out.
    yield* migration(
      "20261203000000_view",
      "CREATE VIEW notes AS SELECT note FROM events;\n",
    );
    const lost = yield* Effect.flip(apply(1000, "never sent"));
    expect(lost).toMatchObject({ _tag: "ExecutionUncertain" });
    const { attempt } = yield* at(1, "migrate status");
    const nothing =
      /DDL log of the database does not show what became of this attempt/;
    yield* at(1, "migrate resolve " + attempt, nothing);
    yield* at(0, "migrate apply", nothing);
    // Runs with an ID of its own, or with the one of an attempt.
    const under = (query: string, id: string, settings = {}) =>
      Effect.tryPromise(async () => {
        const client = createClient({
          url: servers[0]!,
          database: "unanswered",
        });
        try {
          await client.command({
            query,
            query_id: id,
            clickhouse_settings: {
              // What the CLI sends.
              distributed_ddl_task_timeout: "181",
              ...settings,
            },
          });
        } finally {
          await client.close();
        }
      });
    // Somebody else makes the same change. The request could still arrive.
    const view = "CREATE VIEW notes AS SELECT note FROM events";
    yield* under(view, crypto.randomUUID());
    yield* at(1, "migrate resolve " + attempt, nothing);
    yield* at(0, "migrate apply", nothing);
    yield* send(0, "DROP VIEW unanswered.notes");
    yield* under(view, attempt);
    // ClickHouse removes old entries. Then only the server that got the request
    // can prove it, with its query log.
    const removeEntry = Effect.fnUntraced(function* (id: string) {
      const [entry] = yield* rows<{ name: string }>(
        0,
        `SELECT name FROM system.zookeeper WHERE path = '/clickbox/unanswered/log' AND position(value, 'initial_query_id: ${id}') > 0`,
      );
      yield* Effect.promise(() =>
        compose(
          "exec",
          "replica1",
          "clickhouse",
          "keeper-client",
          "--port=9181",
          `--query=rmr '/clickbox/unanswered/log/${entry!.name}'`,
        ),
      );
    });
    yield* removeEntry(attempt);
    yield* send(0, "SYSTEM FLUSH LOGS");
    yield* at(1, "migrate resolve " + attempt, nothing);
    yield* at(0, "migrate resolve " + attempt);
    expect((yield* at(0, "migrate status")).pending).toBe(0);

    // Only Clickbox sends its IDs. These are mistakes that it still notices.
    for (const [index, [name, other, failure]] of [
      [
        "first",
        "CREATE VIEW other AS SELECT 1 AS x",
        /another statement with the ID/,
      ],
      // Without its entry, this proves nothing, because it did not wait.
      ["early", "CREATE VIEW early AS SELECT 1 AS x", nothing],
      // Nor does this, because the query log does not say whether it waited.
      ["hidden", "CREATE VIEW hidden AS SELECT 1 AS x", nothing],
      [
        "second",
        "CREATE VIEW second AS SELECT 2 AS x",
        /Cannot prove the intended change/,
      ],
    ].entries() as ArrayIterator<[number, [string, string, RegExp]]>) {
      yield* migration(
        `2026120${index + 4}000000_${name}`,
        `CREATE VIEW ${name} AS SELECT 1 AS x;\n`,
      );
      yield* Effect.flip(apply(1000, "never sent"));
      const open = (yield* at(0, "migrate status")).attempt;
      yield* under(
        other,
        open,
        name === "early"
          ? { distributed_ddl_task_timeout: "0" }
          : { log_query_settings: name === "hidden" ? 0 : 1 },
      );
      if (failure === nothing) {
        yield* removeEntry(open);
        yield* send(0, "SYSTEM FLUSH LOGS");
      }
      yield* at(0, "migrate resolve " + open, failure);
      // Leave the history as if this one had never been there.
      yield* send(0, `DROP VIEW unanswered.${other.split(" ")[2]}`);
      yield* send(
        0,
        `ALTER TABLE shared.migrations DELETE WHERE attempt = '${open}' SETTINGS mutations_sync = 2`,
      );
      yield* at(0, "migrate apply");
    }
    // If somebody uses the ID for another query during a run, the log cannot
    // tell. The check at the end does, and so does the next run.
    yield* migration(
      "20261210000000_reused",
      "CREATE VIEW reused AS SELECT 1 AS x;\n",
    );
    const other = "CREATE VIEW reused AS SELECT 2 AS x";
    expect(yield* Effect.flip(apply(20_000, { other }))).toMatchObject({
      reason: expect.stringMatching(/Target verification failed after apply/),
    });
    yield* at(1, "schema diff", /"name":"reused","change":"changed"/);
    yield* migration(
      "20261211000000_after",
      "CREATE VIEW after AS SELECT 1 AS x;\n",
    );
    yield* at(1, "migrate apply", /reused/);
    expect(
      yield* count(
        0,
        "shared.migrations WHERE phase = 'failed' AND database_name = 'unanswered'",
      ),
    ).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// In this process, so it needs a real clock.
it.live("records a refusal only if nothing can have run", () =>
  Effect.gen(function* () {
    const { at, migration, apply } = yield* shared("refused", events);
    yield* at(0, "migrate apply");
    yield* send(0, "INSERT INTO refused.events VALUES (1, 'a')");
    for (const server of [0, 1] as const) {
      yield* send(
        server,
        "CREATE USER guarded IDENTIFIED BY 'clickbox' SETTINGS max_table_size_to_drop = 1",
      );
      for (const grant of [
        "ALL ON refused.*",
        "INSERT, SELECT, SHOW, CREATE TABLE ON shared.*",
        "SELECT ON system.*",
      ])
        yield* send(server, `GRANT ${grant} TO guarded`);
    }
    yield* migration("20261202000000_drop", "DROP TABLE events;\n");
    const { confirmation } = yield* at(0, "migrate plan");
    // Once with the error of the server, and once without any answer.
    for (const answer of ["arrives", "lost"] as const) {
      expect(
        yield* Effect.flip(apply(5000, answer, confirmation, "guarded")),
      ).toMatchObject({ _tag: "InvalidMigration" });
      const status = yield* at(1, "migrate status");
      expect(status.blocked).toBeUndefined();
      expect(status.pending).toBe(1);
    }
    expect(yield* count(1, "refused.events")).toBe(1);
    const { applied } = yield* at(0, "migrate apply --confirm " + confirmation);
    expect(applied).toHaveLength(1);

    // A row policy hides that this one ran, so it must not count as refused.
    yield* migration(
      "20261202500000_seen",
      "CREATE VIEW seen AS SELECT 1 AS x;\n",
    );
    yield* send(
      0,
      "CREATE ROW POLICY hide ON system.zookeeper USING name NOT IN ('committed', 'try') TO guarded",
    );
    expect(
      yield* Effect.flip(apply(1000, "lost", undefined, "guarded")),
    ).toMatchObject({ _tag: "ExecutionUncertain" });
    const { attempt } = yield* at(0, "migrate status");
    yield* send(0, "DROP ROW POLICY hide ON system.zookeeper");
    yield* at(0, "migrate resolve " + attempt);
    expect((yield* at(0, "migrate status")).pending).toBe(0);

    // Without access to Keeper, for a statement that does not need it.
    for (const server of [0, 1] as const) {
      yield* send(server, "CREATE USER limited IDENTIFIED BY 'clickbox'");
      for (const grant of [
        "SELECT, SHOW ON refused.*",
        "INSERT, SELECT, SHOW, CREATE TABLE ON shared.*",
        "SELECT ON system.clusters",
        "SELECT ON system.database_replicas",
        "SELECT ON system.replicas",
      ])
        yield* send(server, `GRANT ${grant} TO limited`);
    }
    yield* migration(
      "20261203000000_one",
      "CREATE VIEW one AS SELECT 1 AS x;\n",
    );
    yield* at(0, "migrate apply", /ACCESS_DENIED.*Missing grant/, "limited");
    expect((yield* at(1, "migrate status")).blocked).toBeUndefined();
    for (const server of [0, 1] as const)
      yield* send(server, "GRANT CREATE VIEW ON refused.* TO limited");
    yield* migration(
      "20261203000000_one",
      "CREATE VIEW one AS SELECT 2 AS x;\n",
    );
    const corrected = yield* at(0, "migrate apply", undefined, "limited");
    expect(corrected.applied).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// Each ClickHouse version has to agree with the list of proofs.
it.live("knows what proves that every server has a change", () =>
  Effect.gen(function* () {
    yield* shared("facts", "");
    const run = (sql: string) => send(0, sql, "facts");
    const table = "(id UInt64, a String, n UInt64, d Date, e Date)";
    for (const sql of [
      `CREATE TABLE t ${table} ENGINE = ReplicatedMergeTree ORDER BY id`,
      "CREATE TABLE o (id UInt64) ENGINE = ReplicatedMergeTree ORDER BY id",
      "CREATE MATERIALIZED VIEW r REFRESH EVERY 1 YEAR APPEND TO o AS SELECT id FROM t",
    ])
      yield* run(sql);
    // In this order, so that each one has something to change.
    const log = {
      create:
        "CREATE TABLE x (id UInt64) ENGINE = ReplicatedMergeTree ORDER BY id",
      renameTable: "RENAME TABLE x TO y",
      dropTable: "DROP TABLE y",
      view: "CREATE MATERIALIZED VIEW v TO o AS SELECT id FROM t",
      modifyQuery: "ALTER TABLE v MODIFY QUERY SELECT id + 1 AS id FROM t",
      storedView:
        "CREATE MATERIALIZED VIEW s ENGINE = MergeTree ORDER BY id AS SELECT id FROM t",
      ordinaryView: "CREATE VIEW w AS SELECT id FROM t",
      dropView: "DROP VIEW w",
      dictionary:
        "CREATE DICTIONARY d (id UInt64, n UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 't')) LAYOUT(FLAT()) LIFETIME(0)",
      dropDictionary: "DROP DICTIONARY d",
      modifyRefresh: "ALTER TABLE r MODIFY REFRESH EVERY 2 YEAR APPEND",
      modifySetting: "ALTER TABLE t MODIFY SETTING max_parts_in_total = 5000",
      resetSetting: "ALTER TABLE t RESET SETTING max_parts_in_total",
      modifyComment: "ALTER TABLE t MODIFY COMMENT 'x'",
      commentColumn: "ALTER TABLE t COMMENT COLUMN a 'y'",
    };
    const own = {
      addColumn: "ALTER TABLE t ADD COLUMN b String",
      renameColumn: "ALTER TABLE t RENAME COLUMN b TO c",
      dropColumn: "ALTER TABLE t DROP COLUMN c",
      modifyColumn: "ALTER TABLE t MODIFY COLUMN a String DEFAULT 'z'",
      modifyCodec: "ALTER TABLE t MODIFY COLUMN a CODEC(ZSTD(1))",
      modifyColumnTTL: "ALTER TABLE t MODIFY COLUMN n TTL d + INTERVAL 1 YEAR",
      removeColumnTTL: "ALTER TABLE t MODIFY COLUMN n REMOVE TTL",
      modifyTTL: "ALTER TABLE t MODIFY TTL e + INTERVAL 1 YEAR",
      removeTTL: "ALTER TABLE t REMOVE TTL",
      addIndex: "ALTER TABLE t ADD INDEX i a TYPE minmax GRANULARITY 1",
      dropIndex: "ALTER TABLE t DROP INDEX i",
      addProjection: "ALTER TABLE t ADD PROJECTION p (SELECT id ORDER BY a)",
      dropProjection: "ALTER TABLE t DROP PROJECTION p",
    };
    const known = (...proof: (string | undefined)[]) =>
      Object.entries(proofs).flatMap(([kind, by]) =>
        proof.includes(by) ? [kind] : [],
      );
    expect(Object.keys(log).toSorted()).toEqual(known("log").toSorted());
    expect(Object.keys(own).toSorted()).toEqual(
      known("table", "mutation").toSorted(),
    );
    const kindOf = (sql: string) =>
      Effect.map(
        Effect.scoped(parseChanges([sql + ";"])),
        ([step]) => step!.kind,
      );
    const shown = (server: 0 | 1) =>
      rows(
        server,
        "SELECT name, create_table_query FROM system.tables WHERE database = 'facts' AND name NOT LIKE '.inner%' ORDER BY name",
      );
    const { version, mutations, mutationsLike, altered } =
      yield* tableInKeeper("facts.t");
    // The second server gets these with the DDL log, not with this queue.
    yield* send(1, "SYSTEM STOP REPLICATION QUEUES facts.t");
    const start = yield* version;
    for (const [kind, sql] of Object.entries(log)) {
      // Only adopt reads this one.
      if (kind !== "storedView") expect(yield* kindOf(sql)).toBe(kind);
      const before = yield* shown(0);
      yield* run(sql);
      const now = yield* shown(0);
      expect(now, kind).not.toEqual(before);
      expect(yield* shown(1), kind).toEqual(now);
    }
    expect(yield* version).toBe(start);
    yield* send(1, "SYSTEM START REPLICATION QUEUES facts.t");
    for (const [kind, sql] of Object.entries(own)) {
      expect(yield* kindOf(sql)).toBe(kind);
      const before = yield* version;
      yield* run(sql);
      const now = yield* version;
      expect(now, kind).toBe(before + 1);
      const mutates = proofs[kind as keyof typeof own] === "mutation";
      expect(yield* altered(now), kind).toBe(mutates ? "1" : "0");
      expect(yield* mutations(now), kind).toBe(mutates ? 1 : 0);
    }
    // A type change that rewrites values is the exception of proofOf.
    yield* run("ALTER TABLE t MODIFY COLUMN n UInt128");
    expect(yield* altered(yield* version)).toBe("1");
    expect(yield* mutations(yield* version)).toBe(1);
    // These can run twice, and each one has a mutation with only this command.
    yield* run("ALTER TABLE t ADD PROJECTION p (SELECT id ORDER BY a)");
    expect(known("command")).toEqual([
      "materializeProjection",
      "clearProjection",
    ]);
    for (const command of ["MATERIALIZE PROJECTION p", "CLEAR PROJECTION p"]) {
      yield* run("ALTER TABLE t " + command);
      yield* run("ALTER TABLE t " + command);
      expect(yield* mutationsLike(command)).toBe(2);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("restores and pushes definitions on every server", () =>
  Effect.gen(function* () {
    const { at, text, dir, fs, correct } = yield* shared(
      "fixed",
      events +
        `CREATE TABLE totals (id UInt64, n UInt64) ENGINE = ReplicatedSummingMergeTree ORDER BY id;
CREATE MATERIALIZED VIEW to_totals TO totals AS SELECT id, count() AS n FROM events GROUP BY id;
CREATE VIEW recent AS SELECT id FROM events;
CREATE DICTIONARY names (id UInt64, n UInt64 DEFAULT 0) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'totals')) LAYOUT(FLAT()) LIFETIME(0);
`,
    );
    const run = (sql: string, server: 0 | 1 = 0) => send(server, sql, "fixed");
    const queue = (action: "STOP" | "START") =>
      run(`SYSTEM ${action} REPLICATION QUEUES fixed.events`, 1);
    const same = Effect.gen(function* () {
      const shown = (server: 0 | 1) =>
        rows<{ name: string; sql: string }>(
          server,
          "SELECT name, create_table_query AS sql FROM system.tables WHERE database = 'fixed' ORDER BY name",
        );
      const first = yield* shown(0);
      expect(yield* shown(1)).toEqual(first);
      return first.map((t) => t.sql).join("\n");
    });
    const clean = Effect.gen(function* () {
      yield* same;
      for (const server of [0, 1] as const)
        expect((yield* at(server, "schema diff")).changes).toEqual([]);
    });
    yield* at(0, "migrate apply");
    yield* clean;

    // Changes by hand, of each kind of object and with both kinds of proof.
    for (const sql of [
      "ALTER TABLE events ADD COLUMN extra UInt64",
      "ALTER TABLE events MODIFY SETTING max_parts_in_total = 5000",
      "ALTER TABLE events MODIFY COMMENT 'by hand'",
      "ALTER TABLE to_totals MODIFY QUERY SELECT id, count() + 1 AS n FROM events GROUP BY id",
      "CREATE OR REPLACE VIEW recent AS SELECT id + 1 AS id FROM events",
      "DROP DICTIONARY names",
    ])
      yield* run(sql, 1);
    yield* run("SYSTEM SYNC DATABASE REPLICA fixed");
    yield* run("SYSTEM SYNC REPLICA events");
    yield* run("SYSTEM SYNC REPLICA events", 1);

    // Without the grant, only the preview works.
    for (const server of [0, 1] as const)
      for (const sql of [
        "CREATE USER fixer IDENTIFIED BY 'clickbox'",
        "GRANT ALL ON fixed.* TO fixer",
        "GRANT INSERT, SELECT, SHOW, CREATE TABLE ON shared.* TO fixer",
        "GRANT SELECT ON system.clusters TO fixer",
        "GRANT SELECT ON system.database_replicas TO fixer",
        "GRANT SELECT ON system.replicas TO fixer",
      ])
        yield* send(server, sql);
    const missing = /GRANT SELECT ON system\.zookeeper TO/;
    const flags = "schema restore --allow-destructive --preserve-history";
    const preview = yield* text(0, flags, "fixer");
    expect(preview, preview.stderr).toMatchObject({ exitCode: 0 });
    expect(preview.stderr).toMatch(/schema restore --confirm would stop\. /);
    expect(preview.stderr).toMatch(missing);
    expect(preview.stderr).not.toContain("migrate apply");
    yield* at(0, "schema restore --confirm any", missing, "fixer");

    // A server that is behind stops it before the first statement.
    const { confirmation, sql } = yield* at(0, flags);
    expect(sql.length).toBeGreaterThan(5);
    yield* queue("STOP");
    yield* run("ALTER TABLE events ADD COLUMN late String");
    const end = count(0, "system.zookeeper WHERE path = '/clickbox/fixed/log'");
    const before = yield* end;
    const behind = /replica2 still has an older definition of events/;
    for (const server of [0, 1] as const)
      yield* at(server, `${flags} --confirm ${confirmation}`, behind);
    expect((yield* text(1, flags)).stderr).toMatch(behind);
    expect(yield* end).toBe(before);
    yield* queue("START");
    yield* run("SYSTEM SYNC REPLICA events", 1);
    yield* at(0, `${flags} --confirm ${confirmation}`, /Stale approval/);
    expect(yield* end).toBe(before);

    const next = yield* at(0, flags);
    yield* at(1, `${flags} --confirm ${next.confirmation}`);
    yield* clean;
    expect((yield* at(0, flags)).changes).toEqual([]);

    // From schema/, with a new table and a view that writes to it.
    const schema = join(dir, "schema");
    yield* fs.makeDirectory(schema, { recursive: true });
    const files = {
      events:
        "CREATE TABLE events (id UInt64, old String, note String DEFAULT 'none') ENGINE = ReplicatedMergeTree ORDER BY id COMMENT 'pushed';",
      totals:
        "CREATE TABLE totals (id UInt64, n UInt64) ENGINE = ReplicatedSummingMergeTree ORDER BY id;",
      to_totals:
        "CREATE MATERIALIZED VIEW to_totals TO totals AS SELECT id, count() AS n FROM events GROUP BY id;",
      recent: "CREATE VIEW recent AS SELECT id, note FROM events;",
      names:
        "CREATE DICTIONARY names (id UInt64, n UInt64 DEFAULT 1) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'totals')) LAYOUT(FLAT()) LIFETIME(0);",
      copies:
        "CREATE TABLE copies (id UInt64) ENGINE = ReplicatedMergeTree ORDER BY id;",
      to_copies:
        "CREATE MATERIALIZED VIEW to_copies TO copies AS SELECT id FROM events;",
    };
    for (const [name, file] of Object.entries(files))
      yield* fs.writeFileString(join(schema, name + ".sql"), file + "\n");
    const push = "schema push --allow-destructive --preserve-history";
    const pushed = yield* at(1, push);
    yield* at(0, `${push} --confirm ${pushed.confirmation}`);
    expect(yield* same).toMatch(/copies[^]*pushed[^]*note/);
    // It does not touch them again before a migration has them.
    yield* at(1, push, /copies: Existing unmanaged object/);
    for (const sql of ["DROP VIEW to_copies", "DROP TABLE copies"])
      yield* run(sql);
    for (const name of ["copies", "to_copies"])
      yield* fs.remove(join(schema, name + ".sql"));
    for (const server of [0, 1] as const)
      expect((yield* at(server, push)).changes).toEqual([]);

    // Plain tables would have other rows on each server.
    yield* fs.writeFileString(
      join(schema, "plain.sql"),
      "CREATE TABLE plain (id UInt64) ENGINE = MergeTree ORDER BY id;\n",
    );
    const several = /plain[^]*2 replicas|2 replicas[^]*plain/;
    const warned = yield* text(0, push + " --json");
    expect(warned.stderr).toMatch(several);
    const last = yield* end;
    yield* at(
      0,
      `${push} --confirm ${JSON.parse(warned.stdout).confirmation}`,
      several,
    );
    expect(yield* end).toBe(last);
    yield* fs.remove(join(schema, "plain.sql"));

    // A replica outside the database gets rows that the new view never sees.
    yield* send(1, "CREATE DATABASE IF NOT EXISTS beyond");
    const [found] = yield* rows<{ path: string }>(
      1,
      "SELECT zookeeper_path AS path FROM system.replicas WHERE database = 'fixed' AND table = 'events'",
    );
    yield* send(
      1,
      `CREATE TABLE beyond.events (id UInt64, old String, note String DEFAULT 'none') ENGINE = ReplicatedMergeTree('${found!.path}', 'outsider') ORDER BY id`,
    );
    yield* fs.writeFileString(
      join(schema, "more.sql"),
      "CREATE MATERIALIZED VIEW more TO totals AS SELECT id, 1 AS n FROM events;\n",
    );
    const outside = /View more reads events, which has 3 replicas/;
    const early = yield* text(0, push + " --json");
    expect(early.stderr).toMatch(/schema push --confirm would stop\. /);
    expect(early.stderr).toMatch(outside);
    const { confirmation: token } = JSON.parse(early.stdout);
    yield* at(0, `${push} --confirm ${token}`, outside);
    expect(yield* end).toBe(last);
    yield* send(1, "DROP TABLE beyond.events SYNC");

    // Another set of servers needs another approval.
    yield* send(1, "DROP DATABASE fixed SYNC");
    const left = yield* end;
    yield* at(0, `${push} --confirm ${token}`, /Stale approval/);
    expect(yield* end).toBe(left);
    yield* replica(1, "fixed");
    yield* run("SYSTEM SYNC DATABASE REPLICA fixed", 1);
    const again = yield* at(0, push);
    expect(again.confirmation).toBe(token);
    // The answer of its only statement is lost, and the DDL log proves it.
    yield* correct("schema-push", 20_000, "lost", token);
    expect(yield* sentTimes("fixed", "VIEW more")).toBe(1);
    yield* same;
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// The approval has no journal to name yet, and any server can answer.
it.live("pushes the first replicated table through any server", () =>
  Effect.gen(function* () {
    const { at, dir, fs } = yield* shared("pushed", "");
    // It keeps the project ID, without any migration.
    yield* fs.remove(join(dir, "migrations", "20261201000000_initial"), {
      recursive: true,
    });
    yield* fs.writeFileString(
      join(dir, "clickbox.config.ts"),
      'export default { journal: "unused.migrations" };\n',
    );
    for (const server of [0, 1] as const) yield* replica(server, "unused");
    yield* fs.makeDirectory(join(dir, "schema"), { recursive: true });
    yield* fs.writeFileString(join(dir, "schema", "events.sql"), events);
    const { confirmation } = yield* at(0, "schema push");
    expect((yield* at(1, "schema push")).confirmation).toBe(confirmation);
    yield* at(1, "schema push --confirm " + confirmation);
    for (const server of [0, 1] as const)
      expect(yield* columnsOf(server, "pushed.events")).toBe("id,old");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// In this process, so it needs a real clock.
it.live("stops a correction that is not done on every server", () =>
  Effect.gen(function* () {
    const { at, correct } = yield* shared(
      "halfway",
      events + "CREATE VIEW notes AS SELECT id FROM events;\n",
    );
    yield* at(0, "migrate apply");
    const run = (sql: string, server: 0 | 1 = 0) =>
      send(server, sql, "halfway");
    const preview = Effect.map(
      at(0, "schema restore --allow-destructive"),
      (found) => ({
        token: found.confirmation as string,
        sql: found.sql as string[],
      }),
    );
    const restore = Effect.fnUntraced(function* (
      wait: number,
      answer?: Answer,
      user?: string,
    ) {
      const { token } = yield* preview;
      return yield* correct("schema-restore", wait, answer, token, user);
    });
    const stops = (reason: RegExp) => ({
      _tag: "InvalidMigration",
      reason: expect.stringMatching(reason),
    });
    const settle = Effect.gen(function* () {
      yield* restore(20_000);
      for (const server of [0, 1] as const)
        expect((yield* at(server, "schema diff")).changes).toEqual([]);
    });
    const drift = Effect.gen(function* () {
      yield* run("ALTER TABLE events ADD COLUMN extra UInt64");
      yield* run("DROP VIEW notes");
      yield* run("SYSTEM SYNC DATABASE REPLICA halfway", 1);
      yield* run("SYSTEM SYNC REPLICA events", 1);
    });

    // The answer is good, but one server does not have the change yet.
    yield* drift;
    expect((yield* preview).sql).toHaveLength(2);
    yield* run("SYSTEM STOP REPLICATION QUEUES halfway.events", 1);
    expect(yield* Effect.flip(restore(1500))).toMatchObject(
      stops(
        /accepted this statement.*replica2 still has an older definition of events.*does not send this statement again.*query ID.*check-each-server-after-a-stop.*first of 2 statements.*No later statement was sent/s,
      ),
    );
    expect(yield* sentTimes("halfway", "DROP COLUMN")).toBe(1);
    expect(yield* sentTimes("halfway", "CREATE VIEW notes")).toBe(1);
    yield* run("SYSTEM START REPLICATION QUEUES halfway.events", 1);
    yield* run("SYSTEM SYNC REPLICA events", 1);
    // Only the rest is left.
    expect((yield* preview).sql).toHaveLength(1);
    yield* settle;
    expect(yield* sentTimes("halfway", "DROP COLUMN")).toBe(1);

    // Nothing shows whether this one still arrives.
    yield* drift;
    expect(yield* Effect.flip(restore(1000, "never sent"))).toMatchObject(
      stops(
        /Nothing shows what became of this statement.*Do not run it.*on every server.*check-each-server-after-a-stop.*No later statement was sent/s,
      ),
    );
    expect(yield* sentTimes("halfway", "DROP COLUMN")).toBe(1);

    // The server refuses the second statement, after the first one ran.
    for (const server of [0, 1] as const) {
      yield* send(server, "CREATE USER halted IDENTIFIED BY 'clickbox'");
      for (const grant of [
        "SELECT, SHOW, ALTER, DROP VIEW ON halfway.*",
        "INSERT, SELECT, SHOW, CREATE TABLE ON shared.*",
        "SELECT ON system.*",
      ])
        yield* send(server, `GRANT ${grant} TO halted`);
    }
    expect(
      yield* Effect.flip(restore(5000, "arrives", "halted")),
    ).toMatchObject(
      stops(
        /refused this statement \(ACCESS_DENIED\), and no server ran it.*Of 2 statements, the first 1 ran on every server/s,
      ),
    );
    yield* settle;

    // A server that has not run the entry yet, for changes that only the DDL log
    // can prove. It counts as active for some time after it stopped answering.
    for (const [sql, seen] of [
      ["ALTER TABLE events MODIFY COMMENT 'by hand'", "comment"],
      [
        "ALTER TABLE events MODIFY SETTING max_parts_in_total = 5000",
        "engine_full",
      ],
    ] as const) {
      const shown = (server: 0 | 1) =>
        Effect.map(
          rows<{ text: string }>(
            server,
            `SELECT ${seen} AS text FROM system.tables WHERE database = 'halfway' AND name = 'events'`,
          ),
          ([row]) => row!.text,
        );
      const wanted = yield* shown(0);
      yield* run(sql);
      yield* run("SYSTEM SYNC DATABASE REPLICA halfway", 1);
      const { token } = yield* preview;
      yield* Effect.promise(() => compose("pause", "replica2"));
      const stopped = yield* Effect.exit(
        correct("schema-restore", 1500, "early", token),
      );
      yield* Effect.promise(() => compose("unpause", "replica2"));
      expect(JSON.stringify(stopped)).toMatch(
        /in its DDL log, but it is not done everywhere: replica2 has not run it yet/,
      );
      yield* run("SYSTEM SYNC DATABASE REPLICA halfway", 1);
      for (const server of [0, 1] as const)
        expect(yield* shown(server)).toBe(wanted);
      expect((yield* preview).sql).toEqual([]);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// This waits for a server, so it needs a real clock.
it.live("does not trust a new server that still lacks history", () =>
  Effect.gen(function* () {
    const { fs, dir, migrations } = yield* project;
    yield* fs.writeFileString(
      join(migrations, "20261201000000_initial", "migration.sql"),
      events,
    );
    yield* fs.writeFileString(
      join(dir, "clickbox.config.ts"),
      'export default { journal: "history.migrations" };\n',
    );
    const at = (
      server: 0 | 1,
      args: string,
      failure?: RegExp,
      user = "default",
    ) =>
      clickboxJson(
        [...args.split(" "), migrations],
        servers[server]!.replace("default", user) + "/grown",
        failure,
        dir,
      );
    yield* replica(0, "grown");
    yield* replica(0, "history");
    yield* at(0, "migrate apply");
    yield* send(0, "SYSTEM STOP REPLICATED SENDS history.migrations");
    yield* replica(1, "grown");
    yield* replica(1, "history");
    yield* waitFor(
      count(
        1,
        "system.tables WHERE database = 'history' AND name = 'migrations'",
      ).pipe(Effect.filterOrFail((n) => n === 1)),
    );
    const incomplete = /does not have the whole migration history yet/;
    for (const args of ["migrate status", "migrate plan", "schema diff"])
      yield* at(1, args, incomplete);
    yield* at(1, "migrate apply", incomplete);
    // This account cannot see that something is left to fetch.
    for (const statement of [
      "CREATE USER blind IDENTIFIED BY 'clickbox'",
      "GRANT SELECT, SHOW ON *.* TO blind",
      "CREATE ROW POLICY hide ON system.replicas USING 0 TO blind",
    ])
      yield* send(1, statement);
    yield* at(1, "migrate status", incomplete, "blind");
    yield* send(1, "DROP ROW POLICY hide ON system.replicas");
    yield* send(0, "SYSTEM START REPLICATED SENDS history.migrations");
    yield* send(1, "SYSTEM SYNC REPLICA history.migrations");
    expect((yield* at(1, "migrate status")).applied).toBe(1);

    // The history stays shared once the last replicated table is gone.
    yield* fs.makeDirectory(join(migrations, "20261202000000_drop"));
    yield* fs.writeFileString(
      join(migrations, "20261202000000_drop", "migration.sql"),
      "DROP TABLE events;\n",
    );
    const { confirmation } = yield* at(1, "migrate plan");
    yield* at(1, "migrate apply --confirm " + confirmation);
    // So this still looks at every server.
    expect((yield* at(1, "schema restore")).changes).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// The second server loses its data here, because it is in memory.
it.live("names a server that is offline, and writes nothing", () =>
  Effect.gen(function* () {
    const found = yield* shared("offline", copySchema);
    const { at, migration } = found;
    yield* at(0, "migrate apply");
    yield* jobFiles(found, "copy");
    yield* at(0, "backfill run copy --ingestion-paused --batches 1");
    const batches = yield* count(0, "shared.migrations_backfills");
    yield* migration(
      "20261202000000_note",
      "ALTER TABLE events ADD COLUMN note String;\n",
    );
    const history = yield* count(0, "shared.migrations");
    yield* Effect.promise(() => compose("stop", "replica2"));
    yield* at(0, "migrate apply", /Replica replica2 of offline is offline/);
    yield* at(
      0,
      "backfill run copy --ingestion-paused",
      /Replica replica2 of offline is offline\. .*Then run clickbox backfill resume copy/,
    );
    expect(yield* count(0, "shared.migrations_backfills")).toBe(batches);
    expect(yield* count(0, "shared.migrations")).toBe(history);
    expect(yield* columnsOf(0, "offline.events")).toBe("id");
    yield* Effect.promise(() =>
      compose("up", "--detach", "--wait", "replica2"),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// Last, because it stops a server and that server then starts empty.
it.effect("reads the query logs of a cluster", () =>
  Effect.gen(function* () {
    const { dir, fs } = yield* project;
    const sql = "SELECT 1 AS one\n";
    yield* fs.makeDirectory(join(dir, "queries"));
    yield* fs.writeFileString(join(dir, "queries", "one.sql"), sql);
    // Runs in the database logged, some hours ago.
    const log = (server: 0 | 1, hours: number, runs: number, ms: number) =>
      send(
        server,
        `INSERT INTO system.query_log (type, event_date, event_time,
            query_duration_ms, query_id, current_database, is_initial_query)
          SELECT 'QueryFinish', toDate(event_time), now() - INTERVAL ${hours} HOUR AS event_time,
            ${ms}, 'clickbox-${sourceHash(sql)}-' || toString(generateUUIDv4(number)),
            'logged', 1 FROM numbers(${runs})`,
      );
    const grant = `SELECT(${columns.join(", ")}) ON system.query_log`;
    yield* send(0, "CREATE DATABASE logged");
    for (const server of [0, 1] as const) {
      yield* send(server, "CREATE USER insights IDENTIFIED BY 'clickbox'");
      yield* send(server, `GRANT ${grant} TO insights`);
      yield* send(server, "SYSTEM FLUSH LOGS query_log");
      yield* log(server, 24 * 40, 1, 1);
      yield* log(server, 24 * 10, 30, 100);
    }
    yield* log(0, 24, 30, 100);
    yield* log(1, 24, 30, 200);
    const url = servers[0]!.replace("default", "insights") + "/logged";
    const read = (cluster?: string, ...args: string[]) =>
      Effect.sync(() => {
        const { status, stdout, stderr } = spawnSync(
          process.execPath,
          [
            cli,
            "insights",
            ...(cluster ? ["--cluster", cluster] : []),
            ...args,
          ],
          {
            cwd: dir,
            encoding: "utf8",
            env: { ...process.env, CLICKBOX_URL: url },
          },
        );
        return { exitCode: status, stdout, stderr };
      });
    const failure = Effect.fnUntraced(function* (cluster: string) {
      const { exitCode, stdout, stderr } = yield* read(cluster);
      expect(exitCode, stdout).toBe(2);
      return stderr;
    });
    const json = Effect.fnUntraced(function* (cluster?: string) {
      const { exitCode, stdout, stderr } = yield* read(cluster, "--json");
      expect(exitCode, stdout + stderr).toBe(0);
      return JSON.parse(stdout);
    });

    // Without a cluster, today's grants are enough.
    expect(yield* json()).toMatchObject({
      cluster: null,
      complete: true,
      servers: [{ name: "replica1" }],
      queries: [{ runs: 30, totalMs: 3000 }],
    });
    expect(yield* failure("pair")).toContain("GRANT READ ON REMOTE TO");
    yield* send(0, "GRANT READ ON REMOTE TO insights");
    for (const cluster of ["pair", "twice"]) {
      const found = yield* json(cluster);
      expect(found).toMatchObject({
        cluster,
        complete: true,
        compared: true,
        limits: { time: true, memory: true, threads: true },
        servers: [{ name: "replica1" }, { name: "replica2" }],
        queries: [
          {
            files: ["queries/one.sql"],
            runs: 60,
            totalMs: 9000,
            previous: { runs: 60, totalMs: 6000 },
            versions: [{ p95Ms: 200, servers: 2 }],
          },
        ],
      });
      expect(found.queries[0].change).toBeCloseTo(0.5);
    }
    const text = (yield* read("pair")).stdout;
    expect(text).toMatch(/^queries\/one\.sql +60 .* ≤ 200 ms .* \+50%$/m);
    expect(text).toContain("Read from 2 servers of cluster pair: replica1 (");

    // The same untagged query on both servers.
    for (const server of [0, 1] as const) {
      yield* send(
        server,
        `INSERT INTO system.query_log (type, event_date, event_time,
            query_duration_ms, query_id, current_database, is_initial_query,
            query_kind, tables, normalized_query_hash)
          SELECT 'QueryFinish', toDate(event_time), now() - INTERVAL 5 HOUR AS event_time,
            ${100 + server}, toString(generateUUIDv4(number)), 'logged', 1,
            'Select', ['logged.t${server}'], 18446744073709551615 FROM numbers(30)`,
      );
      // One that moved from the second server to the first.
      yield* send(
        server,
        `INSERT INTO system.query_log (type, event_date, event_time,
            query_duration_ms, query_id, current_database, is_initial_query,
            query_kind, tables, normalized_query_hash)
          SELECT 'QueryFinish', toDate(event_time), now() - INTERVAL ${server ? 240 : 5} HOUR AS event_time,
            100, toString(generateUUIDv4(number)), 'logged', 1,
            'Select', [], 42 FROM numbers(30)`,
      );
      if (server === 0)
        yield* send(
          0,
          `GRANT SELECT(${untaggedColumns.join(", ")}) ON system.query_log TO insights`,
        );
    }
    // Only the second server lacks a grant.
    const lacking = yield* read("pair", "--untagged");
    expect(lacking.stderr).toContain(
      `run on every server\n  GRANT SELECT(${untaggedColumns.join(", ")}) ON`,
    );
    expect(lacking.stderr).not.toContain("READ ON REMOTE");
    yield* send(
      1,
      `GRANT SELECT(${untaggedColumns.join(", ")}) ON system.query_log TO insights`,
    );
    // All columns, but not the other server.
    yield* send(0, "REVOKE READ ON REMOTE FROM insights");
    const alone = yield* read("pair", "--untagged");
    expect(alone.stderr).toContain(
      "cannot read other servers. Ask an administrator to run on every server\n  GRANT READ ON REMOTE TO <account>\n",
    );
    yield* send(0, "GRANT READ ON REMOTE TO insights");
    const listed = yield* read("pair", "--untagged", "--json");
    expect(listed.exitCode, listed.stdout).toBe(0);
    expect(JSON.parse(listed.stdout).untagged.queries).toContainEqual(
      expect.objectContaining({
        hash: "42",
        runs: 30,
        previous: expect.objectContaining({ runs: 30, totalMs: 3000 }),
        change: 0,
      }),
    );
    expect(JSON.parse(listed.stdout).untagged.queries).toContainEqual(
      expect.objectContaining({
        hash: "18446744073709551615",
        kind: "Select",
        tables: ["logged.t0", "logged.t1"],
        runs: 60,
        totalMs: 6030,
        p95Ms: 101,
        servers: 2,
      }),
    );

    // What a server on its own reports about its log.
    yield* send(
      1,
      "ALTER USER insights SETTINGS log_queries_min_query_duration_ms = 50",
    );
    const filtered = yield* json("pair");
    expect(filtered).toMatchObject({ compared: false, complete: true });
    expect(filtered.notes.join("\n")).toContain("at least 50 ms");
    yield* send(1, "ALTER USER insights SETTINGS NONE");

    // The second server samples, and only that one.
    yield* send(
      1,
      "ALTER USER insights SETTINGS log_queries_probability = 0.5",
    );
    for (let i = 0; i < 3; i++) {
      const { compared, notes } = yield* json("pair");
      expect(compared).toBe(false);
      expect(notes[0]).toContain(
        "A server of this cluster may log only a sample",
      );
    }
    yield* send(1, "ALTER USER insights SETTINGS NONE");

    // Settings on the first server do not hide those of the second one.
    const shown = Effect.fnUntraced(function* (one: string, two: string) {
      yield* send(0, "ALTER USER insights SETTINGS " + one);
      yield* send(1, "ALTER USER insights SETTINGS " + two);
      const found = yield* json("pair");
      yield* send(0, "ALTER USER insights SETTINGS NONE");
      yield* send(1, "ALTER USER insights SETTINGS NONE");
      expect(found.queries[0].runs).toBe(60);
      return {
        compared: found.compared,
        limits: found.limits.time,
        notes: found.notes.join("\n"),
      };
    });
    const sample = "may log only a sample";
    const hidden = "hide those on the other servers";
    const explicit =
      "log_queries = 1, log_queries_min_query_duration_ms = 0, log_queries_min_type = 'QUERY_START'";
    for (const [one, two, note] of [
      ["log_queries_probability = 1", "log_queries_probability = 0.5", sample],
      [
        "log_queries_probability = 1, readonly = 1",
        "log_queries_probability = 0.5",
        sample,
      ],
      [explicit, "log_queries_min_query_duration_ms = 50", "at least 50 ms"],
      [explicit, "log_queries = 0", "logging is off"],
      [
        explicit,
        "log_queries_min_type = 'EXCEPTION_WHILE_PROCESSING'",
        "failed queries",
      ],
      // Those of the first server still count for itself.
      ["log_queries_probability = 0.5", "NONE", sample],
      ["log_queries = 0", "NONE", "logging is off"],
      ["log_queries_min_query_duration_ms = 50", "NONE", "at least 50 ms"],
    ] as const) {
      const result = yield* shown(one, two);
      expect(result, one).toMatchObject({
        compared: false,
        limits: !one.includes("readonly"),
      });
      expect(result.notes, one).toContain(note);
      expect(result.notes, one).not.toContain(hidden);
    }
    expect(yield* shown(explicit, explicit)).toMatchObject({
      compared: true,
      limits: true,
    });
    // This account cannot reset its setting, except on ClickHouse 26.4, which
    // accepts DEFAULT for it. Then nothing is hidden.
    const constant = "log_queries_min_type = 'QUERY_FINISH' CONST";
    yield* send(0, "ALTER USER insights SETTINGS " + constant);
    const resets = yield* Effect.promise(async () => {
      const client = createClient({ url });
      try {
        await client.command({
          query: "SELECT 1 SETTINGS log_queries_min_type = DEFAULT",
        });
        return true;
      } catch (error) {
        expect(error).toMatchObject({ code: "452" });
        return false;
      } finally {
        await client.close();
      }
    });
    const fixed = yield* shown(
      constant,
      "log_queries_min_type = 'EXCEPTION_WHILE_PROCESSING'",
    );
    expect(fixed).toMatchObject({ compared: false, limits: true });
    if (resets) {
      expect(fixed.notes).toContain("failed queries");
      expect(fixed.notes).not.toContain(hidden);
    } else expect(fixed.notes).toContain(hidden);

    const [year, month] = (yield* json()).servers[0].version
      .split(".")
      .map(Number);
    const oldAnalyzer = year === 26 && month < 9;
    // Accounts that get one row, or part of a result, still get every server.
    for (const settings of [
      "limit = 1",
      "limit = 1, distributed_group_by_no_merge = 1",
      "distributed_group_by_no_merge = 2",
      "max_result_rows = 1, result_overflow_mode = 'break', max_block_size = 1",
      "aggregate_functions_null_for_empty = 1, readonly = 1",
      "empty_result_for_aggregation_by_empty_set = 1, readonly = 1",
      // Each value is joined as one row, which these must not leave out.
      "join_algorithm = 'hash', max_bytes_in_join = 1, join_overflow_mode = 'break'",
      "join_algorithm = 'hash', max_rows_in_join = 1, join_overflow_mode = 'break'",
      // ClickHouse 26.9 and later refuse this.
      ...(oldAnalyzer ? ["enable_analyzer = 0"] : []),
    ]) {
      yield* send(0, "ALTER USER insights SETTINGS " + settings);
      expect(yield* json("pair"), settings).toMatchObject({
        compared: true,
        servers: [{ name: "replica1" }, { name: "replica2" }],
        queries: [
          { runs: 60, totalMs: 9000, previous: { runs: 60, totalMs: 6000 } },
        ],
      });
    }
    yield* send(0, "ALTER USER insights SETTINGS NONE");

    // An error is not a server that is missing.
    expect(yield* failure("nowhere")).toContain("has no cluster nowhere");
    expect(yield* failure("no_secret")).toContain(
      "refused the connection from another",
    );
    yield* send(
      1,
      "REVOKE SELECT(read_rows) ON system.query_log FROM insights",
    );
    expect(yield* failure("pair")).toContain("on every server");
    yield* send(1, `GRANT ${grant} TO insights`);
    // A limit that only the second server reaches.
    yield* send(1, "ALTER USER insights SETTINGS max_bytes_to_read = 1");
    expect(yield* failure("pair")).toContain("than allowed");
    yield* send(1, "ALTER USER insights SETTINGS NONE");

    // This server has only existed for a few days.
    yield* send(
      1,
      "ALTER TABLE system.query_log DELETE WHERE event_time < now() - INTERVAL 5 DAY SETTINGS mutations_sync = 2",
    );
    const shorter = yield* json("pair");
    expect(shorter).toMatchObject({
      compared: false,
      complete: true,
      queries: [{ runs: 60, previous: null, newVersionSince: null }],
    });
    // The first server has runs of ten days ago.
    const start =
      /because the shortest log of these servers starts at (\S+) (\S+) UTC/.exec(
        shorter.notes.join("\n"),
      )!;
    expect(Date.parse(`${start[1]}T${start[2]}Z`)).toBeGreaterThan(
      Date.now() - 2 * 86_400_000,
    );

    yield* Effect.tryPromise(() =>
      compose("stop", "--timeout", "1", "replica2"),
    );
    const partial = yield* json("pair");
    expect(partial).toMatchObject({
      complete: false,
      compared: false,
      servers: [{ name: "replica1" }],
      queries: [{ runs: 30, previous: null, change: null }],
    });
    expect(partial.notes[0]).toContain(
      "At least one server of cluster pair did not answer.",
    );
    // Its own settings would leave out a server without a word.
    yield* send(0, "ALTER USER insights SETTINGS skip_unavailable_shards = 1");
    expect((yield* json("pair")).notes[0]).toContain("did not answer.");
    // This account cannot leave out a server.
    yield* send(0, "ALTER USER insights SETTINGS readonly = 1");
    expect(yield* failure("pair")).toContain("may not leave it out");
    yield* send(
      0,
      "ALTER USER insights SETTINGS readonly = 1, skip_unavailable_shards = 1",
    );
    const silent = yield* json("pair");
    expect(silent).toMatchObject({ complete: false, compared: false });
    expect(silent.notes[0]).toContain("leave out servers of the cluster");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
