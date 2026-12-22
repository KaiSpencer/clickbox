import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AnalysisEngine, Database, restrictAnalysis } from "@clickbox/core";
import { Effect, FileSystem, Layer } from "effect";
import { join } from "node:path";
import { fileNotes } from "../src/notes.ts";
import { createProber } from "../src/prober.ts";

const schema = Layer.effect(AnalysisEngine)(
  Effect.gen(function* () {
    const db = yield* Database;
    yield* db.command(
      "CREATE TABLE events (id UInt64, name String) ENGINE=MergeTree ORDER BY id",
    );
    return yield* restrictAnalysis(db);
  }),
).pipe(Layer.provide(Database.chdb));

it.live("fails instead of reporting no notes when planning fails", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({
      prefix: "clickbox-notes-test-",
    });
    const broken = join(directory, "child.mjs");
    yield* fs.writeFileString(broken, "process.exit(1)");
    const prober = yield* Effect.acquireRelease(
      Effect.sync(() => createProber(broken)),
      (p) => Effect.promise(() => p.close()),
    );
    const judge = (sql: string) =>
      Effect.result(fileNotes(new Map([["a.sql", sql]]), "test", prober));
    // Nothing here has to be planned, so the process is never needed.
    expect(yield* judge("SELECT id FROM events")).toMatchObject({
      _tag: "Success",
    });
    expect(
      yield* judge("SELECT id FROM events WHERE name = 'x'"),
    ).toMatchObject({ _tag: "Failure" });
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(schema, NodeServices.layer)),
  ),
);
