import { mkdirSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as Effect from "effect/Effect";
import { containerName } from "./container.ts";

// Not from HOME, which a second session can have set to something else.
const home = () => {
  try {
    return userInfo().homedir;
  } catch {
    return homedir();
  }
};

/**
 * Outside the project, because people delete `.clickbox` to clear its cache.
 * A new file in its place would not be locked.
 */
export const lockPath = (root: string) =>
  join(home(), ".local", "state", "clickbox", containerName(root) + ".lock");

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
