import { byRevision, type Event } from "./plan.ts";
import { fault } from "./changes.ts";
import { Database } from "@clickbox/core";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { externalSteps, readSteps, type MigrationSteps } from "./source.ts";
import { validateReplay } from "./validate.ts";
import {
  align,
  alignLive,
  differences,
  readSchema,
  replayed,
  replayReason,
  tables,
  type Snapshot,
} from "./catalog.ts";

export const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export {
  align,
  alignLive,
  fault,
  differences,
  readSchema,
  replayed,
  replayReason,
  type Snapshot,
};
export const inspectSchema = Effect.fn("Schema.inspect")(function* (
  names?: ReadonlySet<string>,
  identities?: Map<string, string>,
) {
  const db = yield* Database;
  return yield* readSchema(db, names, false, identities);
});
// Read live objects and give those that match the expected definition its text.
export const inspectAgainst = Effect.fn("Schema.inspectAgainst")(function* (
  expected: Snapshot,
  steps: MigrationSteps,
  names: ReadonlySet<string>,
  identities?: Map<string, string>,
) {
  return yield* alignLive(
    yield* Database,
    expected,
    steps,
    yield* inspectSchema(names, identities),
  );
});
// schema/ beside the migrations directory holds the desired definitions.
export const desiredDirectory = Effect.fn("Schema.desiredDirectory")(function* (
  root: string,
) {
  const directory = resolve(root, "..", "schema");
  if (directory === resolve(root))
    return yield* fault(
      root,
      "The migrations directory cannot be named schema when a saved schema is used. Move the migrations or the definitions.",
    );
  return directory;
});
export const definitions = Effect.fn("Schema.definitions")(function* (
  directory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(directory)))
    return yield* fault(
      directory,
      "Missing schema directory. Add CREATE statements or run migrate adopt.",
    );
  const files = (yield* fs.readDirectory(directory, { recursive: true }))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  if (!files.length)
    return yield* fault(
      directory,
      "No SQL definitions. Refusing to infer deletions.",
    );
  const steps = yield* readSteps(directory, [files]);
  const seen = new Set<string>();
  for (const s of steps) {
    if (s.kind !== "create" && s.kind !== "view")
      return yield* fault(
        s.path,
        "Desired schema files may contain only CREATE statements.",
      );
    if (seen.has(s.target))
      return yield* fault(s.path, "Duplicate definition for " + s.target);
    seen.add(s.target);
  }
  return steps.sort(
    (a, b) => Number(a.kind === "view") - Number(b.kind === "view"),
  );
});

export const reconstruct = Effect.fn("Schema.reconstruct")(function* (
  steps: MigrationSteps,
  cacheRoot?: string,
  root = cacheRoot,
) {
  const external = root ? yield* externalSteps(root) : [];
  const contracts = new Set(external.map((s) => s.target));
  for (const step of steps)
    if (
      contracts.has(step.target) ||
      (step.kind === "renameTable" && contracts.has(step.to)) ||
      (step.kind === "view" && contracts.has(step.destination))
    )
      return yield* fault(step.target, "Cannot write to an external table.");
  steps = [...external, ...steps];
  yield* validateReplay(steps);
  return yield* Effect.gen(function* () {
    const db = yield* Database;
    const fs = yield* FileSystem.FileSystem;
    const ddl = steps.filter((s) => s.kind !== "insert");
    const key = hash([
      "schema-v4",
      [...contracts],
      yield* db.rows("SELECT version() AS version"),
      ddl.map((s) => s.sql),
    ]);
    const directory = resolve(cacheRoot ?? ".", "..", ".clickbox", "cache");
    const file = join(directory, key + ".json");
    if (cacheRoot && (yield* fs.exists(file))) {
      const cached = yield* Effect.option(
        fs
          .readFileString(file)
          .pipe(
            Effect.flatMap(
              Schema.decodeUnknownEffect(
                Schema.fromJsonString(
                  Schema.Struct({ digest: Schema.String, state: tables }),
                ),
              ),
            ),
          ),
      );
      if (
        cached._tag === "Some" &&
        cached.value.digest === hash([key, cached.value.state])
      )
        return cached.value.state;
    }
    for (const step of ddl)
      yield* db
        .command(step.sql)
        .pipe(
          Effect.mapError((e) =>
            fault(step.path, "Schema replay failed: " + replayReason(e)),
          ),
        );
    const state = (yield* replayed(yield* inspectSchema(), ddl)).filter(
      (t) => !contracts.has(t.name),
    );
    if (cacheRoot)
      yield* fs
        .makeDirectory(directory, { recursive: true })
        .pipe(
          Effect.andThen(
            fs.writeFileString(
              file,
              JSON.stringify({ digest: hash([key, state]), state }),
            ),
          ),
          Effect.ignore,
        );
    return state;
  }).pipe(Effect.provide(Database.chdb));
});

export function tableIds(
  tables: readonly { name: string; uuid: string; engine?: string }[],
) {
  return JSON.stringify(
    tables
      .filter(
        (t) => t.engine !== "MaterializedView" && !/^0[-0]+$/.test(t.uuid),
      )
      .map((t) => [t.name, t.uuid]),
  );
}

const decodeIds = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Tuple([Schema.String, Schema.String.check(Schema.isUUID())]),
    ),
  ),
);

// Journal rows arrive unordered. Follow table lifetimes in migration order,
// then apply any explicit acknowledgements at each migration boundary.
export const recordedIdentities = Effect.fn("Schema.recordedIdentities")(
  function* (steps: MigrationSteps, events: readonly Event[]) {
    const ids = new Map<string, string>();
    const byPath = Map.groupBy(
      events.filter((e) => e.table_ids),
      (e) => e.path,
    );
    const apply = Effect.fn("Schema.readIds")(function* (event: Event) {
      for (const [name, uuid] of yield* decodeIds(event.table_ids!))
        ids.set(name, uuid);
    });
    for (const event of events)
      if (event.phase === "adopted" && event.table_ids) yield* apply(event);
    for (const step of steps) {
      if (step.kind === "dropTable" || step.kind === "renameTable") {
        const uuid = ids.get(step.target);
        ids.delete(step.target);
        if (uuid && step.kind === "renameTable") ids.set(step.to, uuid);
      }
      const group = byPath.get(step.path) ?? [];
      for (const event of group)
        if (event.phase === "succeeded" || event.phase === "verified")
          yield* apply(event);
      for (const event of group
        .filter((e) => e.phase === "identity")
        .sort(byRevision))
        yield* apply(event);
    }
    return ids;
  },
);

export const drift = Effect.fn("Schema.drift")(function* (
  applied: MigrationSteps,
  root?: string,
  justApplied: MigrationSteps = [],
  events: readonly Event[] = [],
) {
  const expected = yield* reconstruct(applied, undefined, root);
  if (root) {
    const external = yield* externalSteps(root);
    if (external.length) {
      const contract = yield* reconstruct(external);
      const mismatches = differences(
        contract,
        yield* inspectAgainst(
          contract,
          external,
          new Set(external.map((s) => s.target)),
        ),
      );
      if (mismatches.length)
        return yield* fault(
          mismatches.map((c) => c.name).join(", "),
          "External schema changed. Review schema pull --external before deployment.",
        );
    }
  }
  const owned = new Set(expected.map((t) => t.name));
  // Verify removals at dispatch. Later reuse of a retired name is unmanaged.
  for (const step of justApplied)
    if (
      step.kind === "renameTable" ||
      step.kind === "dropView" ||
      step.kind === "dropTable"
    )
      owned.add(step.target);
  const live = new Map<string, string>();
  const actual = yield* inspectAgainst(expected, applied, owned, live);
  const recorded = yield* recordedIdentities(applied, events);
  const replacements = [...recorded].flatMap(([name, before]) => {
    const after = live.get(name);
    return after && before !== after
      ? [{ name, change: "replaced", before, after }]
      : [];
  });
  return {
    expected,
    actual,
    replacements,
    changes: [...differences(expected, actual), ...replacements],
  };
});
