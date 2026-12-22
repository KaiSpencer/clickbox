import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as Effect from "effect/Effect";

export const lockPath = (root: string) => join(root, ".clickbox", "dev.lock");

const busy = (error: unknown) =>
  error instanceof Error && "errcode" in error && error.errcode === 5;

/**
 * Held for the current scope. False while another process holds the lock.
 *
 * SQLite takes a file lock that the system releases when its owner dies, which
 * Node has no other way to ask for. The file is empty and stays where it is,
 * because deleting a lock file lets two processes lock different files.
 */
export const acquire = (path: string) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        mkdirSync(dirname(path), { recursive: true });
        const file = new DatabaseSync(path);
        try {
          file.exec("BEGIN EXCLUSIVE");
          return file;
        } catch (error) {
          file.close();
          if (busy(error)) return undefined;
          throw error;
        }
      },
      catch: (error) =>
        Error("Cannot lock " + path + ": " + (error as Error).message),
    }),
    (file) => Effect.sync(() => file?.close()),
  ).pipe(Effect.map((file) => file !== undefined));
