import { compileBindings } from "@clickbox/analyzer/query";
import { parameters } from "../../packages/clickbox/src/bindings.ts";
import { load, InvalidMigration } from "@clickbox/migrations/source";
import { Migrator } from "@clickbox/migrations";
import { localAnalysis } from "@clickbox/migrations/local";
import { join } from "node:path";
import { Effect, FileSystem } from "effect";
import { AnalysisEngine, Database } from "@clickbox/core";
import { analyze } from "@clickbox/analyzer";
import { root, verifyReplay, migrations, liveOnly } from "../fixtures.ts";
import { cases } from "./cases.ts";
import {
  baseline,
  profileQuery,
  same,
  verifyProfile,
  versions,
} from "./profile.ts";

export const pair =
  "UTC embedded=" + versions.embedded + " server=" + versions.server;
// chDB binds text, and null for a Nullable parameter. Clickbox itself only
// sends it samples, which are never null.
const bindings = ({ input, embedded }: (typeof cases)[number]["examples"][0]) =>
  (embedded ??
    Object.fromEntries(
      Object.entries(input).map(([key, value]) => [key, String(value)]),
    )) as Record<string, string>;

export const verifyAnalysis = Effect.fn("Compatibility.analysis")(function* (
  engine: keyof typeof versions,
  info: string,
) {
  const db = yield* AnalysisEngine;
  const fs = yield* FileSystem.FileSystem;
  verifyProfile(yield* db.rows(profileQuery, {}), engine, info);
  const files = yield* fs.readDirectory(join(root, "queries"));
  same(
    cases.map((c) => c.file).sort(),
    files.filter((f) => f.endsWith(".sql")).sort(),
    info + " fixture coverage",
  );
  for (const fixture of cases) {
    const context = info + " " + engine + " queries/" + fixture.file;
    if (!fixture.examples.length)
      throw Error(context + " requires an execution example");
    const sql = yield* fs.readFileString(join(root, "queries", fixture.file));
    const inferred = yield* analyze(sql).pipe(
      Effect.mapError(() => Error(context + " analysis failed")),
    );
    same({ ...inferred.params }, fixture.params, context + " parameters");
    same(Object.entries(inferred.row), fixture.columns, context + " columns");
    for (const [i, example] of fixture.examples.entries()) {
      const rows = yield* db
        .rows(
          "DESCRIBE TABLE (\n" + compileBindings(sql, fixture.params) + "\n)",
          bindings(example),
          async () => parameters(fixture.params).bind(example.input),
        )
        .pipe(
          Effect.mapError(() => Error(context + " describe #" + i + " failed")),
        );
      same(
        rows.map((row) => {
          const { name, type } = row as { name: string; type: string };
          return [name, type];
        }),
        fixture.columns,
        context + " describe #" + i,
      );
    }
  }
});

// A separate writable session lets the test select a lossless JSON wire
// representation without changing the production read-only mapper.
const verifyEmbeddedRows = Effect.gen(function* () {
  const db = yield* Database;
  const fs = yield* FileSystem.FileSystem;
  for (const [key, value] of Object.entries(baseline))
    yield* db.command("SET " + key + " = " + value);
  yield* verifyReplay;
  yield* db.command("SET output_format_json_quote_64bit_integers = 1");
  yield* db.command("SET readonly = 1");
  verifyProfile(yield* db.rows(profileQuery), "embedded", pair, true);
  for (const fixture of cases) {
    const sql = yield* fs.readFileString(join(root, "queries", fixture.file));
    for (const [i, example] of fixture.examples.entries()) {
      const compiled = compileBindings(sql, fixture.params);
      const context = pair + " embedded queries/" + fixture.file + " #" + i;
      const rows = yield* db
        .rows(fixture.projectJson?.(compiled) ?? compiled, bindings(example))
        .pipe(Effect.mapError(() => Error(context + " execution failed")));
      const expected = example.rows.map((row) =>
        Object.fromEntries(
          Object.entries(row).map(([k, v]) => [
            k,
            typeof v === "bigint" ? String(v) : v,
          ]),
        ),
      );
      same(rows, example.json ?? expected, context + " JSONEachRow");
    }
  }
});

export const embeddedAnalysis = Effect.gen(function* () {
  const steps = yield* load(migrations);
  yield* verifyAnalysis("embedded", pair).pipe(
    Effect.provide(localAnalysis(steps)),
  );
});
export const embeddedRows = verifyEmbeddedRows.pipe(
  Effect.provide(Database.chdb),
  Effect.provide(Migrator.layer),
);

export const replayRejection = Effect.gen(function* () {
  const steps = yield* load(liveOnly);
  // If replay executes before validating the entire snapshot, this first
  // statement fails on the missing table instead of reporting the function.
  const seed = (yield* load(migrations)).find(
    (step) => step.kind === "insert",
  )!;
  const error = yield* AnalysisEngine.pipe(
    Effect.provide(localAnalysis([seed, ...steps])),
    Effect.flip,
  );
  if (
    !(error instanceof InvalidMigration) ||
    error.path !== steps[0]!.path ||
    !error.reason.includes("function sleep")
  )
    throw Error("Expected actionable replay rejection at " + steps[0]!.path);
});
