import * as Effect from "effect/Effect";
import {
  close,
  closeSync,
  constants,
  createReadStream,
  fstat,
  fstatSync,
  open,
  openSync,
  readFileSync,
} from "node:fs";
import type { Readable } from "node:stream";
import { DatabaseError } from "./database.ts";

// This is apart from the entry point, which also runs in a browser.

// Opening a named pipe would wait for a writer, and block the exit. Windows has
// no such flag. Look at what was opened, because a path can change in between.
const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
const irregular = () => Error("Not a regular file");

export function readText(file: string) {
  const fd = openSync(file, flags);
  try {
    if (!fstatSync(fd).isFile()) throw irregular();
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** Read a data file while it is sent, because it can be large. */
export const withFile = <A, E, R>(
  file: string,
  use: (values: Readable) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.callback<Readable, DatabaseError>((resume) => {
      // Nothing was sent, so the outcome is known.
      const fail = (cause: unknown) =>
        resume(
          Effect.fail(
            new DatabaseError({ operation: "open", cause, reason: "FILE" }),
          ),
        );
      open(file, flags, (error, fd) => {
        if (error) return fail(error);
        fstat(fd, (error, stat) => {
          if (error || !stat.isFile())
            return close(fd, () => fail(error ?? irregular()));
          const values = createReadStream("", { fd });
          // Without a listener an error would end the process. The request
          // that reads this reports it.
          values.on("error", () => {});
          resume(Effect.succeed(values));
        });
      });
    }),
    use,
    (values) => Effect.sync(() => values.destroy()),
  );
