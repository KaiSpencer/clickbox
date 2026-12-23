import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { readBytes } from "@clickbox/core/data-file";
import { fault } from "@clickbox/migrations/changes";
import { refusal, stray, type Stray } from "@clickbox/migrations/encoding";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

/**
 * The definitions at one moment. Everything in a round reads this copy, because
 * the files on disk can change between any two reads.
 */
export type Files = {
  readonly migrations: string;
  /** Two copies are equal if this is. */
  readonly key: string;
  /** The names of the files in each directory that exists. */
  readonly directories: ReadonlyMap<string, readonly string[]>;
  /** By path. Something that exists but cannot be read has no text. */
  readonly contents: ReadonlyMap<string, string | undefined>;
  /** Those with bytes that the text cannot show. */
  readonly strays: readonly Stray[];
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
 * Looking is more reliable here than file events, which stop when a directory
 * is replaced, as a Git checkout does, and need every directory to exist first.
 */
export function take(migrations: string): Files {
  const directories = new Map<string, string[]>();
  const contents = new Map<string, string | undefined>();
  const strays: Stray[] = [];
  for (const name of ["schema", "external"]) {
    const root = join(dirname(migrations), name);
    const definitions: string[] = [];
    // Anything that this cannot examine may hold definitions, so it is part of
    // the copy without a text. Its removal can fix a save.
    const walk = (directory: string, parents: readonly string[]) => {
      const real = realpathSync(directory);
      // A link to one of its own parents would never end.
      if (parents.includes(real)) throw Error("Directory contains itself");
      for (const entry of readdirSync(directory).sort()) {
        const path = join(directory, entry);
        const wanted = entry.endsWith(".sql") || entry === "requires.json";
        if (wanted) definitions.push(relative(root, path));
        try {
          if (wanted) {
            const bytes = readBytes(path);
            contents.set(path, bytes.toString("utf8"));
            const found = stray(join(name, relative(root, path)), bytes);
            if (found && entry.endsWith(".sql")) strays.push(found);
          } else if (statSync(path).isDirectory())
            walk(path, [...parents, real]);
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
  const key = JSON.stringify([
    [...directories.keys()],
    [...contents].map(([path, text]) => [path, text ?? null]),
    strays,
  ]);
  return { migrations, key, directories, contents, strays };
}

export const interval = "250 millis";

/**
 * Two equal copies in a row. A single one can mix two versions, in which a
 * table that moved between two files looks deleted.
 */
export const settled = Effect.fn("Dev.settled")(function* (migrations: string) {
  let previous = take(migrations);
  for (;;) {
    yield* Effect.sleep(interval);
    const files = take(migrations);
    if (files.key === previous.key) return files;
    previous = files;
  }
});

/** Let an effect read the definitions from this copy and not from the disk. */
export const using =
  (files: Files) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      for (const [path, text] of files.contents)
        if (text === undefined)
          return yield* fault(path, "Clickbox cannot read this.");
      const refused = refusal(files.strays);
      if (refused) return yield* refused;
      const disk = yield* FileSystem.FileSystem;
      const known = ["schema", "external"].map((name) =>
        join(dirname(files.migrations), name),
      );
      return yield* effect.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...disk,
          exists: (path) =>
            known.includes(resolve(path))
              ? Effect.succeed(files.directories.has(resolve(path)))
              : known.some((directory) =>
                    resolve(path).startsWith(directory + sep),
                  )
                ? Effect.succeed(files.contents.has(resolve(path)))
                : disk.exists(path),
          readDirectory: (path, options) => {
            const names = files.directories.get(resolve(path));
            return names
              ? Effect.succeed([...names])
              : disk.readDirectory(path, options);
          },
          readFileString: (path, encoding) => {
            const text = files.contents.get(resolve(path));
            return text === undefined
              ? disk.readFileString(path, encoding)
              : Effect.succeed(text);
          },
        }),
      );
    });
