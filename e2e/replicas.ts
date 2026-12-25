import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { createClient } from "@clickhouse/client";
import { afterAll, beforeAll } from "vitest";
import { ConfigProvider, Effect, FileSystem, Layer, Schedule } from "effect";
import { Database, DatabaseError, type DatabaseShape } from "@clickbox/core";
import { Migrator } from "@clickbox/migrations";
import { runJob } from "@clickbox/migrations/backfill";
import { ReplicaWait } from "@clickbox/migrations/cluster";
import { JournalName } from "@clickbox/migrations/journal";
import { reconcile } from "@clickbox/migrations/reconcile";
import range from "../compatibility.json" with { type: "json" };
import { clickbox, clickboxJson, root } from "./fixtures.ts";

// Two servers that share one Keeper, and projects on them. Each file of
// `nub run test:replicas` starts its own servers.
const image =
  process.env.CLICKBOX_REPLICAS_IMAGE ??
  "clickhouse/clickhouse-server:" +
    range.reference +
    "@" +
    range.pins[range.reference as keyof typeof range.pins].digest;
export const compose = (...args: string[]) =>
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
export const servers = [
  process.env.CLICKBOX_E2E_REPLICA1_PORT || "18125",
  process.env.CLICKBOX_E2E_REPLICA2_PORT || "18126",
].map((port) => "http://default:clickbox@127.0.0.1:" + port);

export const startServers = () => {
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
};

export const send = (server: 0 | 1, query: string, database = "default") =>
  Effect.tryPromise(async () => {
    const client = createClient({ url: servers[server], database });
    try {
      await client.command({ query });
    } finally {
      await client.close();
    }
  });
export const count = (server: 0 | 1, table: string) =>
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
export const replica = (server: 0 | 1, name: string, shard = 1) =>
  send(
    server,
    `CREATE DATABASE ${name} ENGINE = Replicated('/clickbox/${name}', '${shard}', '{replica}')`,
  );

export const waitFor = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.retry(effect, {
    schedule: Schedule.spaced("500 millis"),
    times: 20,
  });

export const ranges = {
  version: 2,
  strategy: "range",
  range: { column: "id", type: "UInt64", from: 0, to: 2 },
  batchSize: 1,
};
export const project = Effect.gen(function* () {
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
export const own = (stderr: string) =>
  stderr.replace(
    /^Clickbox: ClickHouse \S+ is outside the tested range \S+\. Continuing\.\n/m,
    "",
  );

export type Answer =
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
export const inProcess =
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
export const shared = Effect.fnUntraced(function* (
  name: string,
  schema: string,
) {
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
export const rows = <T>(server: 0 | 1, query: string) =>
  Effect.tryPromise(async () => {
    const client = createClient({ url: servers[server] });
    try {
      const result = await client.query({ query, format: "JSONEachRow" });
      return await result.json<T>();
    } finally {
      await client.close();
    }
  });
export const columnsOf = (server: 0 | 1, table: string) =>
  Effect.map(
    rows<{ name: string }>(
      server,
      `SELECT name FROM system.columns WHERE concat(database, '.', table) = '${table}' ORDER BY position`,
    ),
    (found) => found.map((c) => c.name).join(),
  );
// How often the database got this statement.
export const sentTimes = (database: string, text: string) =>
  count(
    0,
    `system.zookeeper WHERE path = '/clickbox/${database}/log' AND position(value, '${text}') > 0`,
  );
export const events =
  "CREATE TABLE events (id UInt64, old String) ENGINE = ReplicatedMergeTree ORDER BY id;\n";

export const jobFiles = Effect.fnUntraced(function* (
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
export const copySchema = `CREATE TABLE events (id UInt64) ENGINE = ReplicatedMergeTree ORDER BY id;
CREATE TABLE copies (id UInt64) ENGINE = ReplicatedMergeTree ORDER BY id;
`;
