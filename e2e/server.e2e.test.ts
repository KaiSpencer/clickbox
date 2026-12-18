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
} from "./fixtures.ts";
import { join } from "node:path";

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
  return { client, url, db: Database.borrow(client) };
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
              "../packages/cli/dist/index.js",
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
      "matches embedded inference to live metadata and detects server drift",
      () =>
        Effect.gen(function* () {
          const { client, url, db } = yield* database;
          yield* run(check, url, /get_events\.sql.*clickbox1.*events/);
          yield* Migrator.apply(migrations).pipe(Effect.provide(db));
          yield* run(check, url);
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
            embedded: yield* Context.get(embedded, AnalysisEngine).rows(
              version,
              {},
            ),
            server: yield* target.rows(version),
          });
          for (const query of [
            sql,
            sql.replace("id, name", "id, name AS label"),
          ]) {
            const inferred = yield* analyze(query).pipe(
              Effect.provideContext(embedded),
            );
            const fields = Object.entries(inferred.row);
            expect(fields, info).toEqual([
              ["id", "UInt64"],
              [query === sql ? "name" : "label", "String"],
            ]);
            const params = { workspaceId: "9007199254740993" };
            const described = yield* target.rows(
              "DESCRIBE TABLE (" + query + ")",
              params,
            );
            expect(
              described.map((row) => {
                const { name, type } = row as { name: string; type: string };
                return [name, type];
              }),
              info,
            ).toEqual(fields);
            const response = yield* Effect.tryPromise(() =>
              client.query({
                query,
                query_params: params,
                format: "JSONCompactEachRowWithNamesAndTypes",
              }),
            );
            const body = yield* Effect.tryPromise(() => response.text());
            const [names, types] = body.split("\n");
            expect(JSON.parse(names!), info).toEqual(
              fields.map(([name]) => name),
            );
            expect(JSON.parse(types!), info).toEqual(
              fields.map(([, type]) => type),
            );
          }
          yield* target.command(
            "ALTER TABLE events RENAME COLUMN name TO label",
          );
          yield* run(check, url, /get_events\.sql.*clickbox1.*name/);
          yield* analyze(sql).pipe(Effect.provideContext(embedded));
        }),
    );
  },
);
