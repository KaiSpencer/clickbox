import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { createHash } from "node:crypto";
import { classifyMigration, migrationStatements } from "@clickbox/core/lexer";

export class InvalidMigration extends Schema.TaggedError<InvalidMigration>()(
  "InvalidMigration",
  { path: Schema.String, reason: Schema.String },
) {
  get file() {
    return this.path.replace(/#\d+$/, "");
  }
  get message() {
    return this.path + ": " + this.reason;
  }
}

const list = Effect.fn("MigrationSource.list")(function* (
  path: string,
  pattern: RegExp,
  prefix = "",
) {
  const fs = yield* FileSystem.FileSystem;
  const entries = (yield* fs.readDirectory(path)).filter(
    (name) => prefix || name !== ".clickbox.json",
  );
  if (prefix && entries.length === 1 && entries[0] === "migration.sql")
    return entries;
  const ids = new Set<string>();
  for (const name of entries) {
    const id = pattern.exec(name)?.[1];
    if (!id || ids.has(id))
      return yield* new InvalidMigration({
        path: prefix + name,
        reason: "Invalid or duplicate prefix",
      });
    ids.add(id);
  }
  return entries.toSorted();
});

export const discover = Effect.fn("MigrationSource.discover")(function* (
  root: string,
) {
  const path = yield* Path.Path;
  const dirs = yield* list(root, /^(\d{14})_[a-z0-9_]+$/);
  const groups: string[][] = [];
  for (const dir of dirs) {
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
    groups.push(files.map((file) => dir + "/" + file));
  }
  return groups;
});

export const readSteps = Effect.fn("MigrationSource.readSteps")(function* (
  root: string,
  groups: readonly (readonly string[])[],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const steps = [];
  for (const files of groups) {
    const entries = [];
    const contents = [];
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
        entries.push({ path: id, sql: statement, ...classification });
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

export const load = Effect.fn("MigrationSource.load")(function* (root: string) {
  return yield* readSteps(root, yield* discover(root));
});
export type MigrationSteps = Effect.Success<ReturnType<typeof readSteps>>;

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
) {
  if (!/^[a-z0-9_]+$/.test(name))
    return yield* new InvalidMigration({
      path: name,
      reason:
        "Use lowercase letters, numbers and underscores, e.g. add_country.",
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
  if (timestamp() === last) now.setUTCSeconds(now.getUTCSeconds() + 1);
  if (timestamp() <= last)
    return yield* new InvalidMigration({
      path: root,
      reason:
        "Latest migration is in the future. Check your system clock and migration order.",
    });
  const dir = path.join(root, timestamp() + "_" + name);
  yield* fs.makeDirectory(dir);
  const file = path.join(dir, id ? "migration.sql" : "001_migration.sql");
  yield* fs.writeFileString(file, "-- " + name + "\n", { flag: "wx" });
  return file;
});
