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
 * Where SQL has its first byte that is not UTF-8. As text, such a byte becomes
 * "\uFFFD", and ClickHouse would store that.
 */
export function strayByte(bytes: Uint8Array) {
  if (isUtf8(bytes)) return undefined;
  let line = 1;
  let column = 1;
  // Editors do not show a byte order mark.
  const mark = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  for (let i = mark ? 3 : 0; ; column++) {
    const lead = bytes[i]!;
    const length = lead < 0x80 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
    if (!isUtf8(bytes.subarray(i, i + length)))
      return { byte: lead.toString(16).toUpperCase(), line, column };
    if (lead === 0x0a || (lead === 0x0d && bytes[i + 1] !== 0x0a)) {
      line++;
      column = 0;
    }
    i += length;
  }
}
type StrayByte = NonNullable<ReturnType<typeof strayByte>>;
/** A file by its name, with its first byte that is not UTF-8. */
export type Stray = readonly [file: string, at: StrayByte];

/** Why the first of these files is refused. It also names the others. */
export function notUtf8([[file, at], ...others]: readonly [Stray, ...Stray[]]) {
  const place = ({ byte, line, column }: StrayByte) =>
    `0x${byte} at line ${line}, column ${column}`;
  const reasons = [`The byte ${place(at)} is not UTF-8.`];
  if (others.length)
    reasons.push(
      `The same is wrong in ${others.map(([name, at]) => `${name} (${place(at)})`).join(", ")}.`,
    );
  reasons.push(
    `Write such a byte as \\x${at.byte} between quotes, or save the file as UTF-8 if it is text in another encoding.`,
  );
  // Migrations and backfills. Nothing runs the other files as they are.
  if (
    [file, ...others.map(([name]) => name)].some((name) =>
      /(^|\/)(\d{14}_\w+|backfills)\//.test(name),
    )
  )
    reasons.push(
      "Only if the file has already run, repair it with the command in https://clickbox.dev/docs/migrations/#files-that-are-not-utf-8 instead, which keeps its checksum.",
    );
  return reasons.join(" ");
}

export class NotUtf8 extends Error {
  readonly at: StrayByte;
  readonly bytes: Uint8Array;
  constructor(file: string, at: StrayByte, bytes: Uint8Array) {
    super(file + ": " + notUtf8([[file, at]]));
    this.at = at;
    this.bytes = bytes;
  }
}

/** The SQL in a file, which has to be UTF-8. */
export function sqlText(file: string, bytes: Buffer) {
  const at = strayByte(bytes);
  if (at) throw new NotUtf8(file, at, bytes);
  return bytes.toString("utf8");
}

export function readText(file: string) {
  const fd = openSync(file, flags);
  try {
    if (!fstatSync(fd).isFile()) throw irregular();
    return sqlText(file, readFileSync(fd));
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
