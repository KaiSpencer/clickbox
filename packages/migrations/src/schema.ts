import { fault } from "./changes.ts";
import { Database } from "@clickbox/core";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { externalSteps, readSteps, type MigrationSteps } from "./source.ts";
import { validateReplay } from "./validate.ts";
import { portable } from "./portable.ts";

export const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export { fault };
const table = Schema.Struct({
  name: Schema.String,
  engine: Schema.String,
  sql: Schema.String,
  columns: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
});
const tables = Schema.Array(table);
export type Snapshot = typeof tables.Type;
const rowsSchema = Schema.Array(
  Schema.Struct({ ...table.fields, database: Schema.String }),
);
export const inspectSchema = Effect.fn("Schema.inspect")(function* (
  names?: ReadonlySet<string>,
) {
  const db = yield* Database;
  return yield* readSchema(db, names, false);
});
export const readSchema = Effect.fn("Schema.read")(function* (
  db: Pick<import("@clickbox/core").DatabaseShape, "rows">,
  names?: ReadonlySet<string>,
  filter = true,
) {
  const rows = yield* Schema.decodeUnknownEffect(rowsSchema)(
    yield* db.rows(
      `SELECT database, name, engine, create_table_query AS sql, cols AS columns
    FROM system.tables
    ANY LEFT JOIN (
      SELECT table AS name, groupArray((column_name, column_type)) AS cols
      FROM (
        SELECT table, name AS column_name, type AS column_type
        FROM system.columns
        WHERE database = currentDatabase()
        ORDER BY table, position
      )
      GROUP BY table
    ) AS details USING name
    WHERE database = currentDatabase()
      AND is_temporary = 0
      ${names && filter ? "AND has(JSONExtract({managed:String}, 'Array(String)'), name)" : ""}
      AND name != '_clickbox_migrations'
      AND NOT (database = 'clickbox' AND name IN ('migrations','backfills'))
    ORDER BY name`,
      names && filter ? { managed: JSON.stringify([...names]) } : {},
    ),
  );
  const result: Snapshot[number][] = [];
  for (const row of rows) {
    if (names && !names.has(row.name)) continue;
    if (!row.sql)
      return yield* fault(
        row.name,
        "Missing definition. Verify metadata privileges.",
      );
    const { sql, engine } = yield* portable(row.sql, row.database, row.engine);
    result.push({
      name: row.name,
      engine,
      sql: sql.replace(
        /, auto_statistics_types = '', default_compression_codec = 'LZ4';$/,
        ";",
      ),
      columns: row.columns,
    });
  }
  return result;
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
      "schema-v2",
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
    const state = (yield* inspectSchema()).filter(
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

export function differences(expected: Snapshot, actual: Snapshot) {
  const names = new Set([...expected, ...actual].map((t) => t.name));
  return [...names].flatMap((name) => {
    const before = expected.find((t) => t.name === name),
      after = actual.find((t) => t.name === name);
    return before?.sql === after?.sql
      ? []
      : [
          {
            name,
            change: !before ? "added" : !after ? "missing" : "changed",
            before: before?.sql,
            after: after?.sql,
          },
        ];
  });
}
export const drift = Effect.fn("Schema.drift")(function* (
  applied: MigrationSteps,
  root?: string,
  justApplied: MigrationSteps = [],
) {
  const expected = yield* reconstruct(applied, undefined, root);
  if (root) {
    const external = yield* externalSteps(root);
    if (external.length) {
      const mismatches = differences(
        yield* reconstruct(external),
        yield* inspectSchema(new Set(external.map((s) => s.target))),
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
  const actual = yield* inspectSchema(owned);
  return { expected, actual, changes: differences(expected, actual) };
});

export function replayReason(e: { reason?: string; cause: unknown }) {
  return (
    (e.reason ?? "check SQL and dependencies") +
    (e.cause instanceof Error
      ? (e.cause.message
          .match(
            /(?:Unknown (?:expression )?identifier|Missing columns:|Unknown column)[: ]+[`'"]?([\w.]+)/i,
          )?.[1]
          ?.replace(/^/, " ") ?? "")
      : "")
  );
}
