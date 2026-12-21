import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { Effect, FileSystem } from "effect";
import { expect } from "@effect/vitest";
import { cli, root, run } from "./fixtures.ts";
import range from "../compatibility.json" with { type: "json" };
import { pins } from "./compatibility/profile.ts";
import { connect, serverTests } from "./server.ts";

// Upgrades ClickHouse under a live project on one data volume. It restarts its
// own server, so only `nub run test:upgrade` runs this file.
const service = "clickhouse-upgrade";
const port = process.env.CLICKBOX_E2E_UPGRADE_PORT || "18124";
const base = "http://default:clickbox@127.0.0.1:" + port;

const compose = (
  args: string[],
  env: Record<string, string | undefined> = {},
) =>
  Effect.tryPromise(() =>
    promisify(execFile)(
      "docker",
      ["compose", "-f", "compose.yaml", "--profile", "upgrade", ...args],
      {
        cwd: root,
        env: { ...process.env, ...env },
        timeout: 300_000,
        maxBuffer: 16 * 1024 * 1024,
      },
    ),
  );

const source = process.env.CLICKBOX_UPGRADE_FROM ?? range.minimum;
const target = process.env.CLICKBOX_UPGRADE_TO ?? range.reference;
const imageFor = (release: string) =>
  "clickhouse/clickhouse-server:" + release + "@" + pins[release]!.digest;
const resolveConfig = Effect.gen(function* () {
  const { stdout } = yield* compose(["config", "--format", "json"], {
    CLICKBOX_E2E_IMAGE: undefined,
    CLICKBOX_E2E_UPGRADE_IMAGE: undefined,
  });
  const config = JSON.parse(stdout) as {
    volumes: Record<string, { name: string }>;
  };
  return {
    from: imageFor(source),
    to: imageFor(target),
    volume: config.volumes["clickbox-upgrade"]!.name,
  };
});

// Never touch the main service: it may be serving other test runs.
const remove = (volume: string) =>
  Effect.gen(function* () {
    yield* compose(["rm", "--force", "--stop", "--volumes", service]);
    yield* Effect.tryPromise(() =>
      promisify(execFile)("docker", ["volume", "rm", "--force", volume], {
        timeout: 120_000,
      }),
    );
  });

const start = (image: string) =>
  compose(["up", "--detach", "--wait", service], {
    CLICKBOX_E2E_UPGRADE_IMAGE: image,
  });

type Json = Record<string, any>;

serverTests("ClickHouse Server upgrade", (it) => {
  it.effect(
    "keeps migrations, adoption, backfills and approvals across " +
      source +
      " to " +
      target,
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const images = yield* resolveConfig;
        // A killed earlier run can leave its container and volume behind.
        yield* remove(images.volume);
        yield* Effect.acquireRelease(start(images.from), () =>
          remove(images.volume).pipe(Effect.orDie),
        );

        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "clickbox-" });
        const app = join(tmp, "app", "migrations");
        const crm = join(tmp, "crm", "migrations");
        const urls = { [app]: base + "/app", [crm]: base + "/crm" };
        const exec = (dir: string, args: string[], failure?: RegExp) =>
          run(["node", cli, ...args, dir, "--json"], urls[dir], failure).pipe(
            Effect.map((result): Json => result && JSON.parse(result.stdout)),
          );
        const migration = (name: string, sql: string) =>
          Effect.gen(function* () {
            const created = yield* exec(app, ["migrate", "create", name]);
            yield* fs.writeFileString(created.path, sql + "\n");
            return created.path.split("/").at(-2) as string;
          });
        const backfill = (name: string, files: Record<string, string>) =>
          Effect.gen(function* () {
            const dir = join(tmp, "app", "backfills", name);
            yield* fs.makeDirectory(dir, { recursive: true });
            for (const [file, content] of Object.entries(files))
              yield* fs.writeFileString(join(dir, file), content + "\n");
          });
        const queries = Effect.gen(function* () {
          const client = yield* connect(base);
          const rows = (query: string) =>
            Effect.tryPromise(async () =>
              (
                await client.query({ query, format: "JSONEachRow" })
              ).json<Json>(),
            );
          const command = (query: string) =>
            Effect.tryPromise(() => client.command({ query }));
          return { rows, command };
        });
        const definitions = (q: Effect.Success<typeof queries>) =>
          q.rows(
            "SELECT database, name, create_table_query AS sql FROM system.tables WHERE database IN ('app','crm') ORDER BY database, name",
          );
        const snapshot = (q: Effect.Success<typeof queries>) =>
          Effect.gen(function* () {
            return {
              totals: yield* q.rows(
                "SELECT toUInt32(id) AS id, toUInt32(n) AS n FROM app.totals ORDER BY id",
              ),
              copies: yield* q.rows(
                "SELECT toUInt32(id) AS id, country FROM app.copies ORDER BY id, country",
              ),
              orders: yield* q.rows(
                "SELECT toUInt32(customer) AS customer, toUInt32(sum(n)) AS n FROM crm.order_counts GROUP BY customer ORDER BY customer",
              ),
            };
          });
        const before = yield* queries;
        expect((yield* before.rows("SELECT version() AS v"))[0]!.v).toBe(
          pins[source]!.version,
        );

        // Project 1: migrations through the CLI, including a view added after
        // its source already holds rows.
        yield* before.command("CREATE DATABASE app");
        yield* migration(
          "create_events",
          "CREATE TABLE events (id UInt64, country String) ENGINE = MergeTree ORDER BY id;\n" +
            "CREATE TABLE legacy (id UInt64, note String) ENGINE = MergeTree ORDER BY id;",
        );
        expect((yield* exec(app, ["migrate", "apply"])).applied).toHaveLength(
          2,
        );
        yield* before.command(
          "INSERT INTO app.events VALUES (1,'GB'),(1,'DE'),(2,'GB'),(3,'FR'),(4,'GB'),(4,'US'),(5,'DE'),(6,'US')",
        );
        yield* migration(
          "add_counts",
          "CREATE TABLE totals (id UInt64, n UInt64) ENGINE = MergeTree ORDER BY id;\n" +
            "CREATE MATERIALIZED VIEW counts TO totals AS SELECT id, count() AS n FROM events GROUP BY id;",
        );
        yield* migration(
          "create_copies",
          "CREATE TABLE copies (id UInt64, country String) ENGINE = MergeTree ORDER BY (id, country);",
        );
        expect((yield* exec(app, ["migrate", "apply"])).applied).toHaveLength(
          3,
        );

        // A three-batch backfill stopped after its first batch.
        yield* exec(app, [
          "backfill",
          "create",
          "totals",
          "--view",
          "counts",
          "--from",
          "1",
          "--to",
          "7",
          "--batch-size",
          "2",
        ]);
        expect(
          yield* exec(app, [
            "backfill",
            "run",
            "totals",
            "--ingestion-paused",
            "--batches",
            "1",
          ]),
        ).toMatchObject({ completed: 1, state: "paused" });
        // A second backfill run to verified.
        yield* backfill("copy", {
          "backfill.json": JSON.stringify({
            source: "events",
            destination: "copies",
            from: 1,
            to: 7,
            batchSize: 3,
          }),
          "backfill.sql":
            "INSERT INTO copies SELECT id, country FROM events WHERE id >= {from:UInt64} AND id < {to:UInt64}",
          "verify.sql":
            "SELECT count() = 8 AND uniqExact(id, country) = 8 AS ok FROM copies WHERE id >= {from:UInt64} AND id < {to:UInt64}",
        });
        expect(
          (yield* exec(app, ["backfill", "run", "copy", "--ingestion-paused"]))
            .state,
        ).toBe("verified");

        // A pending destructive migration, approved but not applied.
        const drop = yield* migration(
          "drop_note",
          "ALTER TABLE legacy DROP COLUMN note;",
        );
        const plan = yield* exec(app, ["migrate", "plan"]);
        expect(plan.confirmation).toBeTruthy();
        yield* exec(app, ["migrate", "apply"], /Destructive/);

        // Project 2: adopt a database that existed before ClickBox.
        yield* before.command("CREATE DATABASE crm");
        for (const sql of [
          "CREATE TABLE crm.customers (id UInt64, name String, updated DateTime) ENGINE = MergeTree ORDER BY id",
          "CREATE TABLE crm.orders (id UInt64, customer UInt64, at DateTime) ENGINE = MergeTree PARTITION BY toYYYYMM(at) ORDER BY (customer, id)",
          "CREATE TABLE crm.order_counts (customer UInt64, n UInt64) ENGINE = MergeTree ORDER BY customer",
          "CREATE MATERIALIZED VIEW crm.customer_orders TO crm.order_counts AS SELECT customer, count() AS n FROM crm.orders GROUP BY customer",
          "INSERT INTO crm.customers VALUES (1,'Ada','2026-01-01 00:00:00'),(2,'Lin','2026-01-02 00:00:00')",
          "INSERT INTO crm.orders VALUES (1,1,'2026-01-03 00:00:00'),(2,1,'2026-02-03 00:00:00'),(3,2,'2026-02-04 00:00:00')",
        ])
          yield* before.command(sql);
        expect((yield* exec(crm, ["migrate", "adopt"])).objects).toHaveLength(
          4,
        );
        expect(
          (yield* exec(crm, ["migrate", "adopt", "--apply"])).recorded,
        ).toBe(true);

        for (const dir of [app, crm])
          expect((yield* exec(dir, ["schema", "diff"])).changes).toEqual([]);
        const status = {
          app: yield* exec(app, ["migrate", "status"]),
          crm: yield* exec(crm, ["migrate", "status"]),
          totals: yield* exec(app, ["backfill", "status", "totals"]),
          copy: yield* exec(app, ["backfill", "status", "copy"]),
        };
        expect(status.app).toMatchObject({ pending: 1 });
        expect(status.totals).toMatchObject({ completed: 1, state: "paused" });
        expect(status.copy).toMatchObject({ state: "verified" });
        const data = yield* snapshot(before);
        expect(data.totals).toEqual([
          { id: 1, n: 2 },
          { id: 2, n: 1 },
        ]);
        const rendered = yield* definitions(before);

        // Upgrade on the same volume.
        yield* compose(["stop", service]);
        yield* start(images.to);
        const after = yield* queries;
        expect((yield* after.rows("SELECT version() AS v"))[0]!.v).toBe(
          pins[target]!.version,
        );
        // Drift, adoption and backfill fingerprints compare this text exactly.
        // If a new pin renders it differently, check those still hold.
        expect(yield* definitions(after)).toEqual(rendered);

        // Recorded state is unchanged and still reads as clean.
        expect(yield* exec(app, ["migrate", "status"])).toEqual(status.app);
        expect(yield* exec(crm, ["migrate", "status"])).toEqual(status.crm);
        expect(yield* exec(app, ["backfill", "status", "totals"])).toEqual(
          status.totals,
        );
        expect(yield* exec(app, ["backfill", "status", "copy"])).toEqual(
          status.copy,
        );
        expect(yield* snapshot(after)).toEqual(data);
        for (const dir of [app, crm])
          expect((yield* exec(dir, ["schema", "diff"])).changes).toEqual([]);
        expect(
          (yield* exec(crm, ["migrate", "adopt", "--apply"])).recorded,
        ).toBe(true);

        // The approval taken before the upgrade still authorizes the same change. Tokens
        // bind to the journal and object UUIDs and the chDB replay, all of
        // which survive the upgrade.
        yield* exec(app, ["migrate", "apply"], /Destructive/);
        expect(
          (yield* exec(app, [
            "migrate",
            "apply",
            "--confirm",
            plan.confirmation,
          ])).applied,
        ).toEqual([drop + "/migration.sql"]);

        // The paused backfill resumes from its second batch without duplicates.
        expect(
          yield* exec(app, [
            "backfill",
            "resume",
            "totals",
            "--ingestion-paused",
          ]),
        ).toMatchObject({ completed: 3, state: "verified" });
        const final = yield* snapshot(after);
        expect(final.totals).toEqual([
          { id: 1, n: 2 },
          { id: 2, n: 1 },
          { id: 3, n: 1 },
          { id: 4, n: 2 },
          { id: 5, n: 1 },
          { id: 6, n: 1 },
        ]);
        expect(final.copies).toEqual(data.copies);
        expect(final.copies).toHaveLength(8);
        expect(final.orders).toEqual([
          { customer: 1, n: 2 },
          { customer: 2, n: 1 },
        ]);
        expect((yield* exec(app, ["backfill", "status", "copy"])).state).toBe(
          "verified",
        );
        for (const dir of [app, crm])
          expect((yield* exec(dir, ["schema", "diff"])).changes).toEqual([]);
        expect((yield* exec(app, ["migrate", "status"])).pending).toBe(0);
      }),
  );
});
