import { execFile, spawnSync } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { createClient } from "@clickhouse/client";
import { afterAll, beforeAll, expect } from "vitest";
import { it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem } from "effect";
import range from "../compatibility.json" with { type: "json" };
import { columns, untaggedColumns } from "../packages/cli/src/insights/log.ts";
import { sourceHash } from "../packages/mapper/src/source-hash.ts";
import { cli, clickbox, clickboxJson, root } from "./fixtures.ts";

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
      yield* fs.makeDirectory(join(migrations, name));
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

it.effect("describes replicated tables, and does not change them yet", () =>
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

    // It says so before anybody approves the plan, and sends nothing.
    const refused = /cannot change a database with replicated tables yet/;
    yield* mine.at(0, "migrate plan", refused);
    yield* mine.at(0, "migrate apply", refused);
    // One replica does not make it possible either. Without any migrations,
    // schema push would create the tables itself.
    yield* replica(0, "alone");
    const pushed = yield* start("pushed");
    yield* fs.copy(join(mine.cwd, "schema"), join(pushed.cwd, "schema"));
    for (const [args, cwd] of [
      ["migrate apply", mine.cwd],
      ["schema push", pushed.cwd],
    ] as const)
      yield* clickboxJson(args.split(" "), servers[0] + "/alone", refused, cwd);
    yield* job("copy", {});
    yield* fs.copy(join(dir, "backfills"), join(mine.cwd, "backfills"));
    yield* clickboxJson(
      ["backfill", "run", "copy", "--ingestion-paused"],
      servers[0] + "/alone",
      refused,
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
      const { stdout } = yield* clickbox(
        ["migrate", "adopt"],
        servers[server] + "/defined",
        (yield* start("text" + server)).cwd,
      );
      expect(stdout).toContain("cannot record a baseline with replicated");
      yield* found.at(server, "migrate adopt --apply", refused);
      yield* found.at(server, "migrate plan", refused);
    }

    // Tables of somebody else come later, because a view could miss their rows.
    const reader = yield* start("reader");
    yield* reader.at(
      0,
      "schema pull --external --table plain",
      /plain: Clickbox cannot use replicated external tables yet, and plain uses ReplicatedMergeTree/,
    );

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
    // This account cannot reset its setting.
    const fixed = yield* shown(
      "log_queries_min_type = 'QUERY_FINISH' CONST",
      "log_queries_min_type = 'EXCEPTION_WHILE_PROCESSING'",
    );
    expect(fixed).toMatchObject({ compared: false, limits: true });
    expect(fixed.notes).toContain(hidden);

    // Accounts that get one row, or part of a result, still get every server.
    for (const settings of [
      "limit = 1",
      "limit = 1, distributed_group_by_no_merge = 1",
      "distributed_group_by_no_merge = 2",
      "max_result_rows = 1, result_overflow_mode = 'break', max_block_size = 1",
      "aggregate_functions_null_for_empty = 1, readonly = 1",
    ]) {
      yield* send(0, "ALTER USER insights SETTINGS " + settings);
      expect(yield* json("pair"), settings).toMatchObject({
        compared: true,
        servers: [{ name: "replica1" }, { name: "replica2" }],
        queries: [{ runs: 60, previous: { runs: 60 } }],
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
    expect(shorter.notes.join("\n")).toContain(
      "because the shortest log of these servers starts at",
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
