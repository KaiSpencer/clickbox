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
import { isUtf8 } from "node:buffer";
import type { Readable } from "node:stream";
import { DatabaseError } from "./database.ts";

// This is apart from the entry point, which also runs in a browser.

// Opening a named pipe would wait for a writer, and block the exit. Windows has
// no such flag. Look at what was opened, because a path can change in between.
const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
const irregular = () => Error("Not a regular file");

/**
 * Why SQL with these bytes cannot be read. As text, every byte that is not
 * UTF-8 becomes "\uFFFD", and ClickHouse would store that.
 */
export function notUtf8(bytes: Uint8Array) {
  if (isUtf8(bytes)) return undefined;
  let line = 1;
  let column = 1;
  for (let i = 0; ; column++) {
    const lead = bytes[i]!;
    const length = lead < 0x80 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
    if (!isUtf8(bytes.subarray(i, i + length))) {
      const byte = lead.toString(16).toUpperCase();
      return `The byte 0x${byte} at line ${line}, column ${column} is not UTF-8. If this is text in another encoding, save the file as UTF-8. To use the byte itself, write \\x${byte} between quotes.`;
    }
    if (lead === 0x0a) {
      line++;
      column = 0;
    }
    i += length;
  }
}

export class NotUtf8 extends Error {}

/** Read SQL, which has to be UTF-8. */
export function readText(file: string) {
  const fd = openSync(file, flags);
  try {
    if (!fstatSync(fd).isFile()) throw irregular();
    const bytes = readFileSync(fd);
    const reason = notUtf8(bytes);
    if (reason) throw new NotUtf8(file + ": " + reason, { cause: reason });
    return bytes.toString("utf8");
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
