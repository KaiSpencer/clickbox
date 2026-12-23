import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
  NotUtf8,
  notUtf8,
  readText,
  type Stray,
} from "@clickbox/core/data-file";
import { fault } from "@clickbox/migrations/changes";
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
  /** The ones of those that are not UTF-8. */
  readonly stray: ReadonlyMap<string, NotUtf8>;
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
  const stray = new Map<string, NotUtf8>();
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
          if (wanted) contents.set(path, readText(path));
          else if (statSync(path).isDirectory()) walk(path, [...parents, real]);
        } catch (error) {
          contents.set(path, undefined);
          if (error instanceof NotUtf8) stray.set(path, error);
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
    [...stray].map(([path, { bytes }]) => [
      path,
      Buffer.from(bytes).toString("latin1"),
    ]),
  ]);
  return { migrations, key, directories, contents, stray };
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
        if (text === undefined) {
          const found = [...files.stray].map(([p, { at }]): Stray => [p, at]);
          const own = found.find(([p]) => p === path);
          return yield* fault(
            path,
            own
              ? notUtf8([own, ...found.filter((other) => other !== own)])
              : "Clickbox cannot read this.",
          );
        }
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
          readFile: (path) => {
            const text = files.contents.get(resolve(path));
            return text === undefined
              ? disk.readFile(path)
              : Effect.succeed(Buffer.from(text));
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
