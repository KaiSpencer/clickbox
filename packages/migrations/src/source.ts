import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { createHash } from "node:crypto";
import { classifyMigration } from "@clickbox/core/lexer";

export class InvalidMigration extends Schema.TaggedError<InvalidMigration>()(
  "InvalidMigration",
  { path: Schema.String, reason: Schema.String },
) {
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
  const entries = yield* fs.readDirectory(path);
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
    for (const relative of files) {
      const sql = (yield* fs.readFileString(
        path.join(root, relative),
      )).replaceAll("\r\n", "\n");
      const classification = yield* classifyMigration(sql).pipe(
        Effect.mapError(
          (reason) =>
            new InvalidMigration({ path: relative, reason: String(reason) }),
        ),
      );
      entries.push({ path: relative, sql, ...classification });
    }
    // Parser classifications are derived, never part of a migration checksum.
    const digest = createHash("sha256")
      .update(JSON.stringify(entries.map(({ path, sql }) => ({ path, sql }))))
      .digest("hex");
    steps.push(...entries.map((entry) => ({ ...entry, digest })));
  }
  return steps;
});

export const load = Effect.fn("MigrationSource.load")(function* (root: string) {
  return yield* readSteps(root, yield* discover(root));
});
export type MigrationSteps = Effect.Success<ReturnType<typeof readSteps>>;
