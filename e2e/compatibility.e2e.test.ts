import { Context, Effect, Layer, FileSystem } from "effect";
import { Database, AnalysisEngine } from "@clickbox/core";
import { analyze } from "@clickbox/analyzer";
import { apply } from "@clickbox/migrations";
import { localAnalysis } from "@clickbox/migrations/local";
import { load } from "@clickbox/migrations/source";
import { join } from "node:path";
import { check, checkRejections, migrations, root, run } from "./fixtures.ts";
import { verifyAnalysis } from "./compatibility/analysis.ts";
import { database, serverTests } from "./server.ts";

// The required pair. Every check here pins the server to the compatibility profile.
serverTests("Compatibility pair", (it) => {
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
        yield* compile(/get_events\.sql.*clickbox1.*UNKNOWN_TABLE/);
        yield* apply(migrations).pipe(Effect.provide(db));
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
            "clickbox-cli/register",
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
            "clickbox-cli/register",
            "compatibility-drift.ts",
            info,
          ],
          url,
        );
        yield* target.command("ALTER TABLE events RENAME COLUMN name TO label");
        yield* compile(/get_events\.sql.*clickbox1.*UNKNOWN_IDENTIFIER/);
        yield* analyze(sql).pipe(Effect.provideContext(embedded));
      }),
  );
});
