import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { createHash } from "node:crypto";
import {
  classifyMigration,
  migrationStatements,
  needsTarget,
} from "@clickbox/core/lexer";

import { InvalidMigration } from "./changes.ts";
import { byHand, hiddenReason, hidesValue } from "./hidden.ts";
import { rebuildsIn, singleSteps } from "./model.ts";
import { creates } from "./objects.ts";
export { InvalidMigration };

const list = Effect.fn("MigrationSource.list")(function* (
  path: string,
  pattern: RegExp,
  prefix = "",
) {
  const fs = yield* FileSystem.FileSystem;
  const entries = (yield* fs.readDirectory(path)).filter(
    (name) =>
      !name.startsWith(".") &&
      name !== "README.md" &&
      (prefix ? name !== "requires.json" : name !== ".clickbox.json"),
  );
  if (prefix && entries.length === 1 && entries[0] === "migration.sql")
    return entries;
  const ids = new Set<string>();
  for (const name of entries) {
    const id = pattern.exec(name)?.[1];
    if (!id || ids.has(id))
      return yield* new InvalidMigration({
        path: prefix + name,
        reason:
          "Invalid or duplicate prefix. Expected " +
          (prefix
            ? "migration.sql or NNN_name.sql"
            : "YYYYMMDDhhmmss_name directories"),
      });
    ids.add(id);
  }
  return entries.toSorted();
});

// The SQL files of one migration directory, in order.
export const migrationFiles = Effect.fn("MigrationSource.files")(function* (
  root: string,
  dir: string,
) {
  const path = yield* Path.Path;
  const files = yield* list(
    path.join(root, dir),
    /^(\d{3})_[a-z0-9_]+\.sql$/,
    dir + "/",
  );
  if (!files.length)
    return yield* new InvalidMigration({
      path: dir,
      reason: "Empty migration",
    });
  return files.map((file) => dir + "/" + file);
});

export const discover = Effect.fn("MigrationSource.discover")(function* (
  root: string,
) {
  const dirs = yield* list(root, /^(\d{14})_[a-z0-9_]+$/);
  const groups: string[][] = [];
  for (const dir of dirs) groups.push(yield* migrationFiles(root, dir));
  return groups;
});

const parseSteps = Effect.fn("MigrationSource.parseSteps")(function* (
  root: string,
  groups: readonly (readonly string[])[],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const steps = [];
  for (const files of groups) {
    const entries = [];
    const contents = [];
    const dir = files[0]?.split("/")[0];
    const gate =
      dir && /^[0-9]{14}_/.test(dir)
        ? path.join(root, dir, "requires.json")
        : undefined;
    let requires: string | undefined;
    if (gate && (yield* fs.exists(gate))) {
      const raw = yield* fs.readFileString(gate);
      const parsed = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(
          Schema.Struct({
            backfill: Schema.String.check(Schema.isPattern(/^[a-z0-9_]+$/)),
          }),
        ),
      )(raw).pipe(
        Effect.mapError(
          () =>
            new InvalidMigration({
              path: gate,
              reason: "Expected a backfill name.",
            }),
        ),
      );
      requires = parsed.backfill;
      contents.push({ path: dir + "/requires.json", sql: raw });
    }
    for (const relative of files) {
      const sql = (yield* fs.readFileString(
        path.join(root, relative),
      )).replaceAll("\r\n", "\n");
      contents.push({ path: relative, sql });
      const statements = yield* migrationStatements(sql).pipe(
        Effect.mapError(
          (reason) =>
            new InvalidMigration({ path: relative, reason: String(reason) }),
        ),
      );
      for (const [i, statement] of statements.entries()) {
        const id =
          statements.length === 1
            ? relative
            : relative + "#" + String(i + 1).padStart(8, "0");
        const classification = yield* classifyMigration(statement).pipe(
          Effect.mapError(
            (reason) =>
              new InvalidMigration({ path: id, reason: String(reason) }),
          ),
        );
        // A migration cannot create such a view, except to repeat what adoption
        // found in the database.
        if (
          classification.kind === "storedView" &&
          /^\d{14}_/.test(dir ?? "") &&
          !(files === groups[0] && /^\d{14}_adopt$/.test(dir ?? ""))
        )
          return yield* new InvalidMigration({ path: id, reason: needsTarget });
        entries.push({
          path: id,
          sql: statement,
          ...classification,
          ...(requires ? { requires } : {}),
        });
      }
    }
    // Parser classifications are derived, never part of a migration checksum.
    const digest = createHash("sha256")
      .update(JSON.stringify(contents))
      .digest("hex");
    steps.push(...entries.map((entry) => ({ ...entry, digest })));
  }
  return steps;
});

export type MigrationSteps = Effect.Success<ReturnType<typeof parseSteps>>;
export const readSteps = Effect.fn("MigrationSource.readSteps")(function* (
  root: string,
  groups: readonly (readonly string[])[],
) {
  const steps = yield* parseSteps(root, groups);
  // Later a history can end in the middle of a migration, so check this here.
  const found = rebuildsIn(steps);
  const rebuilds = new Set<unknown>(found.map((r) => r.copy));
  const copy = steps.find(
    (s) => s.kind === "insert" && s.copy && !rebuilds.has(s),
  );
  if (copy)
    return yield* new InvalidMigration({
      path: copy.path,
      reason:
        "Clickbox copies a table only as part of a rebuild. Its migration has exactly these statements: CREATE TABLE t_new, INSERT INTO t_new (…) SELECT … FROM t, EXCHANGE TABLES t AND t_new, RENAME TABLE t_new TO another name. It cannot wait for a backfill.",
    });
  // A backfill that stalls while its table is renamed or dropped writes to
  // whatever has that name later. No backfill can use the table of a rebuild, so
  // another rebuild may have the same name again.
  const names = new Map<string, string>();
  for (const step of singleSteps(steps)) {
    const rebuild = found.find((r) => r.create.path === step.path);
    const before = rebuild && names.get(rebuild.fresh);
    if (rebuild && before)
      return yield* new InvalidMigration({
        path: step.path,
        reason: `${rebuild.fresh} was the name of another table in ${before}. Give the new table a name that no other table has had.`,
      });
    if (rebuild) continue;
    if (step.kind === "create") names.set(step.target, step.path);
    if (step.kind === "renameTable") names.set(step.to, step.path);
  }
  return steps;
});

export const load = Effect.fn("MigrationSource.load")(function* (root: string) {
  return yield* readSteps(root, yield* discover(root));
});

export const projectId = Effect.fn("MigrationSource.projectId")(function* (
  root: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(root, ".clickbox.json");
  if (!(yield* fs.exists(file))) return undefined;
  const raw = yield* fs.readFileString(file);
  return yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(
      Schema.Struct({ id: Schema.String.check(Schema.isUUID()) }),
    ),
  )(raw).pipe(
    Effect.map((value) => value.id),
    Effect.mapError(
      () =>
        new InvalidMigration({
          path: file,
          reason: "Restore the committed project UUID from version control.",
        }),
    ),
  );
});

export const initialize = Effect.fn("MigrationSource.initialize")(function* (
  root: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(root, { recursive: true });
  const existing = yield* projectId(root);
  if (existing) return existing;
  if ((yield* fs.readDirectory(root)).length)
    return yield* new InvalidMigration({
      path: root,
      reason:
        "Cannot assign a new project ID to existing history. Restore .clickbox.json or keep using the legacy journal.",
    });
  const id = crypto.randomUUID();
  yield* fs.writeFileString(
    path.join(root, ".clickbox.json"),
    JSON.stringify({ id }, null, 2) + "\n",
    { flag: "wx" },
  );
  return id;
});

export const createMigration = Effect.fn("MigrationSource.create")(function* (
  root: string,
  name: string,
  contents?: string,
) {
  if (!/^[a-z0-9_]+$/.test(name))
    return yield* new InvalidMigration({
      path: name,
      reason:
        "Use lowercase letters, numbers and underscores, e.g. add_country.",
    });
  // Every generated migration passes here, so none can have a hidden value.
  if (contents !== undefined && (yield* hidesValue(contents)))
    return yield* new InvalidMigration({
      path: name,
      reason: hiddenReason(byHand),
    });
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const id =
    !(yield* fs.exists(root)) || !(yield* fs.readDirectory(root)).length
      ? yield* initialize(root)
      : yield* projectId(root);
  const groups = yield* discover(root);
  const last = groups.at(-1)?.[0]?.slice(0, 14) ?? "";
  const now = new Date();
  const timestamp = () => now.toISOString().replace(/\D/g, "").slice(0, 14);
  for (let offset = 0; offset < 60 && timestamp() <= last; offset++)
    now.setUTCSeconds(now.getUTCSeconds() + 1);
  if (timestamp() <= last)
    return yield* new InvalidMigration({
      path: root,
      reason:
        "Latest migration is in the future. Check your system clock and migration order.",
    });
  const dir = path.join(root, timestamp() + "_" + name);
  yield* fs.makeDirectory(dir);
  const file = path.join(dir, id ? "migration.sql" : "001_migration.sql");
  yield* fs.writeFileString(file, contents ?? "-- " + name + "\n", {
    flag: "wx",
  });
  return file;
});

// External definitions exist only in disposable replay sessions. They never
// enter a deployment plan or the persistent migration journal.
export const externalSteps = Effect.fn("MigrationSource.external")(function* (
  root: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = path.resolve(root, "..", "external");
  const result: MigrationSteps = [];
  if (!(yield* fs.exists(dir))) return result;
  const files = (yield* fs.readDirectory(dir, { recursive: true }))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  if (!files.length) return result;
  for (const step of yield* readSteps(dir, [files])) {
    if (step.kind !== "create")
      return yield* new InvalidMigration({
        path: step.path,
        reason: "External contracts must be CREATE TABLE definitions.",
      });
    result.push({ ...step, path: "../external/" + step.path });
  }
  return result;
});

/** Refuse a view without a TO table in schema/ that adoption did not write. */
export const adoptedOnly = Effect.fn("Migrations.adoptedOnly")(function* (
  root: string,
  desired: MigrationSteps,
) {
  const views = desired.filter((step) => step.kind === "storedView");
  if (!views.length) return;
  const fs = yield* FileSystem.FileSystem;
  const [first] = (yield* fs.exists(root)) ? yield* discover(root) : [];
  const adopted = first ? yield* readSteps(root, [first]) : [];
  for (const { path, target } of views)
    if (!adopted.some((s) => s.kind === "storedView" && s.target === target))
      return yield* new InvalidMigration({ path, reason: needsTarget });
});

/** The steps of an adoption baseline, which can only define objects. */
export const adoptionSteps = Effect.fn("Migrations.adoption")(function* (
  steps: MigrationSteps,
) {
  const baseline = steps.filter((step) =>
    /^\d{14}_adopt\/migration\.sql(?:#\d+)?$/.test(step.path),
  );
  for (const step of baseline)
    if (!creates(step))
      return yield* new InvalidMigration({
        path: step.path,
        reason: "An adoption baseline must contain only object definitions.",
      });
  return baseline;
});
