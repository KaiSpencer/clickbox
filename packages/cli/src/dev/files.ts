import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { readText } from "@clickbox/core/data-file";
import { fault } from "@clickbox/migrations/changes";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { systemError } from "effect/PlatformError";

/** Where the definitions of a project are. */
export type Source = "schema" | "migrations";

/**
 * The definitions at one moment. Everything in a round reads this copy, because
 * the files on disk can change between any two reads.
 */
export type Files = {
  readonly migrations: string;
  readonly source: Source;
  /** Why this source no longer applies to the project. */
  readonly switched?: string;
  /** Two copies are equal if this is. */
  readonly key: string;
  /** The names of all files below each of these directories that exists. */
  readonly directories: ReadonlyMap<string, readonly string[]>;
  /** The entries of each directory with migrations. */
  readonly listings: ReadonlyMap<string, readonly string[]>;
  /** By path. Something that exists but cannot be read has no text. */
  readonly contents: ReadonlyMap<string, string | undefined>;
};

/** Not being able to tell counts as there, so that nothing looks deleted. */
function present(path: string) {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true;
  }
}

/**
 * An existing `schema/` counts for every command, even if it is empty. Only
 * migrations in a directory with that name have no saved schema beside them.
 */
export function sourceOf(migrations: string): Source {
  const schema = join(dirname(migrations), "schema");
  if (resolve(migrations) === schema) return "migrations";
  return present(schema) || !present(migrations) ? "schema" : "migrations";
}
const roots = (migrations: string, source: Source) => [
  source === "schema" ? join(dirname(migrations), "schema") : migrations,
  join(dirname(migrations), "external"),
];

/**
 * Looking is more reliable here than file events, which stop when a directory
 * is replaced, as a Git checkout does, and need every directory to exist first.
 */
export function take(migrations: string, source: Source = "schema"): Files {
  const directories = new Map<string, string[]>();
  const listings = new Map<string, string[]>();
  const contents = new Map<string, string | undefined>();
  for (const root of roots(migrations, source)) {
    const definitions: string[] = [];
    // Anything that this cannot examine may hold definitions, so it is part of
    // the copy without a text. Its removal can fix a save.
    const walk = (directory: string, parents: readonly string[]) => {
      const real = realpathSync(directory);
      // A link to one of its own parents would never end.
      if (parents.includes(real)) throw Error("Directory contains itself");
      let entries = readdirSync(directory).sort();
      if (root === migrations) {
        entries = entries.filter((entry) => !entry.startsWith("."));
        listings.set(directory, entries);
      }
      for (const entry of entries) {
        const path = join(directory, entry);
        const wanted = entry.endsWith(".sql") || entry === "requires.json";
        if (wanted) definitions.push(relative(root, path));
        try {
          if (wanted) contents.set(path, readText(path));
          else if (statSync(path).isDirectory()) walk(path, [...parents, real]);
        } catch {
          contents.set(path, undefined);
        }
      }
    };
    try {
      walk(root, []);
      directories.set(root, definitions.sort());
    } catch {
      // Only a directory that is really missing means that it defines nothing.
      if (present(root)) contents.set(root, undefined);
    }
  }
  const now = sourceOf(migrations);
  const history = basename(migrations) + "/";
  const switched =
    now === source ||
    (source === "migrations" && !present(join(dirname(migrations), "schema")))
      ? undefined
      : source === "schema"
        ? "schema/ is gone, and this session uses it. Restore it, or restart clickbox dev to use " +
          history
        : "There is a schema/ now, and this session uses " +
          history +
          ". Restart clickbox dev to use schema/, or remove it";
  const key = JSON.stringify([
    switched ?? "",
    [...directories.keys()],
    [...listings],
    [...contents].map(([path, text]) => [path, text ?? null]),
  ]);
  return {
    migrations,
    source,
    switched,
    key,
    directories,
    listings,
    contents,
  };
}

export const interval = "250 millis";

/**
 * Two equal copies in a row. A single one can mix two versions, in which a
 * table that moved between two files looks deleted.
 */
export const settled = Effect.fn("Dev.settled")(function* (
  migrations: string,
  source: Source = "schema",
) {
  let previous = take(migrations, source);
  for (;;) {
    yield* Effect.sleep(interval);
    const files = take(migrations, source);
    if (files.key === previous.key) return files;
    previous = files;
  }
});

/** Let an effect read the definitions from this copy and not from the disk. */
export const using =
  (files: Files) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      if (files.switched) return yield* Effect.fail(Error(files.switched));
      if (
        files.source === "migrations" &&
        !files.directories.has(files.migrations) &&
        !files.contents.has(files.migrations)
      )
        return yield* Effect.fail(
          Error(
            basename(files.migrations) +
              "/ is gone, and this session uses it. Restore it.",
          ),
        );
      for (const [path, text] of files.contents)
        if (text === undefined)
          return yield* fault(path, "Clickbox cannot read this.");
      const disk = yield* FileSystem.FileSystem;
      const known = roots(files.migrations, files.source);
      const inside = (path: string) =>
        known.some((root) => (resolve(path) + sep).startsWith(root + sep));
      // What is not in the copy does not exist, even if the disk has it by now.
      const missing = (path: string) =>
        Effect.fail(
          systemError({
            _tag: "NotFound",
            module: "FileSystem",
            method: "read",
            pathOrDescriptor: path,
          }),
        );
      return yield* effect.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...disk,
          exists: (path) =>
            known.includes(resolve(path))
              ? Effect.succeed(files.directories.has(resolve(path)))
              : inside(path)
                ? Effect.succeed(files.contents.has(resolve(path)))
                : disk.exists(path),
          readDirectory: (path, options) => {
            const names = (
              options?.recursive ? files.directories : files.listings
            ).get(resolve(path));
            if (names) return Effect.succeed([...names]);
            return inside(path)
              ? missing(path)
              : disk.readDirectory(path, options);
          },
          readFileString: (path, encoding) => {
            const text = files.contents.get(resolve(path));
            if (text !== undefined) return Effect.succeed(text);
            return inside(path)
              ? missing(path)
              : disk.readFileString(path, encoding);
          },
        }),
      );
    });
