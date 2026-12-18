import { Context, Effect, FileSystem, Layer } from "effect";
import { expect, layer } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { createClient } from "@clickhouse/client";
import { Database, AnalysisEngine } from "@clickbox/core";
import { analyze } from "@clickbox/analyzer";
import * as Migrator from "@clickbox/migrations";
import { localAnalysis } from "@clickbox/migrations/local";
import { load } from "@clickbox/migrations/source";
import {
  build,
  check,
  migrations,
  root,
  run,
  verifyReplay,
  checkRejections,
  liveOnly,
} from "./fixtures.ts";
import { join } from "node:path";
import { verifyAnalysis } from "./compatibility/analysis.ts";

class Server extends Context.Service<Server, URL>()("tests/Server") {}
const server = Layer.effect(Server)(
  Effect.gen(function* () {
    const external = process.env.CLICKBOX_E2E_URL;
    if (external !== undefined) return new URL(external);
    yield* run([
      "docker",
      "compose",
      "-f",
      "compose.yaml",
      "up",
      "-d",
      "--no-recreate",
      "--wait",
      "clickhouse",
    ]).pipe(
      Effect.mapError(
        (cause) =>
          new Error(
            "Start Docker with Compose or set CLICKBOX_E2E_URL to a disposable server.",
            { cause },
          ),
      ),
    );
    return new URL("http://default:clickbox@127.0.0.1:18123");
  }),
);

const connect = (url: string) =>
  Effect.acquireRelease(
    Effect.sync(() => createClient({ url })),
    (client) => Effect.promise(() => client.close()),
  );
const database = Effect.gen(function* () {
  const base = yield* Server;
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
  const url = new URL("/" + name, base).href;
  const client = yield* connect(url);
  return { url, db: Database.borrow(client) };
});

layer(Layer.merge(NodeServices.layer, server), { excludeTestServices: true })(
  "ClickHouse Server",
  (it) => {
    it.effect(
      "runs the bundled Promise and preload consumers after CLI migrations",
      () =>
        Effect.gen(function* () {
          const bundle = yield* build;
          yield* run(check);
          const { url } = yield* database;
          yield* run(
            [
              "node",
              "../packages/cli/src/index.ts",
              "migrate",
              "apply",
              "migrations",
            ],
            url,
          );
          yield* run(["node", bundle], url);
          yield* run(["nub", "consumer.ts"], url);
          yield* run(
            ["node", "--import", "@clickbox/mapper/register", "consumer.ts"],
            url,
          );
        }),
    );

    it.effect("refuses to repeat a seed when its success record is lost", () =>
      Effect.gen(function* () {
        const { db } = yield* database;
        yield* Effect.gen(function* () {
          yield* verifyReplay;
          const target = yield* Database;
          yield* target.command(
            "ALTER TABLE _clickbox_migrations DELETE WHERE phase = 'succeeded' AND path LIKE '%seed_events%' SETTINGS mutations_sync=1",
          );
          const failure = yield* Effect.flip(Migrator.apply(migrations));
          expect(failure._tag).toBe("UnresolvedAttempt");
          expect(
            yield* target.rows("SELECT toUInt32(count()) AS total FROM events"),
          ).toEqual([{ total: 2 }]);
        }).pipe(Effect.provide(db));
      }),
    );

    it.effect(
      "applies the live-only DEFAULT fixture on a disposable server",
      () =>
        Effect.gen(function* () {
          const { db } = yield* database;
          yield* Migrator.apply(liveOnly).pipe(Effect.provide(db));
          const target = Context.get(yield* Layer.build(db), Database);
          expect(
            yield* target.rows(
              "SELECT default_kind FROM system.columns WHERE database=currentDatabase() AND table='defaults' AND name='id'",
            ),
          ).toEqual([{ default_kind: "DEFAULT" }]);
        }),
    );

    it.effect(
      "matches embedded inference to live metadata and detects server drift",
      () =>
        Effect.gen(function* () {
          const { url, db } = yield* database;
          const fs = yield* FileSystem.FileSystem;
          const sql = yield* fs.readFileString(
            join(root, "queries/get_events.sql"),
          );
          const embedded = yield* Layer.build(
            localAnalysis(yield* load(migrations)),
          );
          const live = yield* Layer.build(db);
          const target = Context.get(live, Database);
          const version = "SELECT version() AS version";
          const info = JSON.stringify({
            profile: "UTC",
            embedded: yield* Context.get(embedded, AnalysisEngine).rows(
              version,
              {},
            ),
            server: yield* target.rows(version),
          });
          const compile = (diagnostic?: RegExp) =>
            run(check, url, diagnostic).pipe(
              Effect.mapError(
                (cause) =>
                  new Error(info + " live compiler check failed", { cause }),
              ),
            );
          yield* compile(/get_events\.sql.*clickbox1.*events/);
          yield* Migrator.apply(migrations).pipe(Effect.provide(db));
          yield* compile();
          yield* checkRejections(url).pipe(
            Effect.mapError(
              (cause) =>
                new Error(info + " SQL rejection check failed", { cause }),
            ),
          );
          yield* verifyAnalysis("embedded", info).pipe(
            Effect.provideContext(embedded),
          );
          yield* verifyAnalysis("server", info).pipe(
            Effect.provideService(AnalysisEngine, target),
          );
          yield* run(
            [
              "node",
              "--import",
              "@clickbox/mapper/register",
              "compatibility-runtime.ts",
              info,
            ],
            url,
          );
          yield* target.command(
            "ALTER TABLE boundaries MODIFY COLUMN bucket UInt64",
          );
          yield* compile(/contracts\.ts.*TS2344/);
          yield* run(
            [
              "node",
              "--import",
              "@clickbox/mapper/register",
              "compatibility-drift.ts",
              info,
            ],
            url,
          );
          yield* target.command(
            "ALTER TABLE events RENAME COLUMN name TO label",
          );
          yield* compile(/get_events\.sql.*clickbox1.*name/);
          yield* analyze(sql).pipe(Effect.provideContext(embedded));
        }),
    );
  },
);
