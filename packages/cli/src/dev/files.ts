import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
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
  /** The names of the SQL files in each directory that exists. */
  readonly directories: ReadonlyMap<string, readonly string[]>;
  readonly contents: ReadonlyMap<string, string | undefined>;
};

/**
 * Looking is more reliable here than file events, which stop when a directory
 * is replaced, as a Git checkout does, and need every directory to exist first.
 */
export function take(migrations: string): Files {
  const directories = new Map<string, string[]>();
  const contents = new Map<string, string | undefined>();
  for (const name of ["schema", "external"]) {
    const directory = join(dirname(migrations), name);
    let names: string[];
    try {
      names = readdirSync(directory, { recursive: true })
        .map(String)
        .filter((file) => file.endsWith(".sql"))
        .sort();
    } catch {
      continue;
    }
    directories.set(directory, names);
    for (const file of names) {
      const path = join(directory, file);
      try {
        contents.set(path, readFileSync(path, "utf8"));
      } catch {
        // Its removal can fix a save, so it is part of the copy.
        contents.set(path, undefined);
      }
    }
  }
  const key = JSON.stringify([
    [...directories.keys()],
    [...contents].map(([path, text]) => [path, text ?? null]),
  ]);
  return { migrations, key, directories, contents };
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
          return yield* fault(path, "Clickbox cannot read this file.");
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
