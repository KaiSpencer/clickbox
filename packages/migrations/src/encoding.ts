import { isUtf8 } from "node:buffer";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";

/** The first byte of an SQL file that is not UTF-8. */
export type Stray = {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly message: string;
};

export const advice =
  "If the file has not run yet, write the byte as an escape such as \\xFF in a string, or save the file as UTF-8. If it has already run, leave it as it is, because an edit changes its checksum, and correct the data with a new migration.";

/**
 * As text, a byte that is not UTF-8 becomes "\uFFFD". Clickbox only warns about
 * it, because a file that already ran must stay as it is.
 */
export function stray(file: string, bytes: Uint8Array): Stray | undefined {
  if (isUtf8(bytes)) return undefined;
  let line = 1;
  let column = 1;
  // Editors do not show a byte order mark.
  const mark = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  for (let i = mark ? 3 : 0; ; column++) {
    const lead = bytes[i]!;
    const length = lead < 0x80 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
    if (!isUtf8(bytes.subarray(i, i + length))) {
      const byte = "0x" + lead.toString(16).toUpperCase();
      return {
        file,
        line,
        column,
        message: `The byte ${byte} is not UTF-8. Clickbox reads it as \uFFFD, and ClickHouse would store that.`,
      };
    }
    if (lead === 0x0a || (lead === 0x0d && bytes[i + 1] !== 0x0a)) {
      line++;
      column = 0;
    }
    // Other positions count UTF-16 units too.
    if (length === 4) column++;
    i += length;
  }
}

/**
 * Every such file among these, and among the .sql files in these directories.
 * Whatever cannot be read is left to the command that needs it.
 */
export function strays(
  paths: readonly string[],
  name: (path: string) => string,
  skip: (path: string) => boolean = () => false,
): Stray[] {
  const seen = new Set<string>();
  const found: Stray[] = [];
  const visit = (path: string, listed: boolean) => {
    if (skip(path)) return;
    try {
      const real = realpathSync(path);
      // Links can lead to the same file twice, or around in a circle.
      if (seen.has(real)) return;
      if (statSync(real).isDirectory()) {
        seen.add(real);
        for (const entry of readdirSync(real).sort())
          visit(join(path, entry), false);
      } else if (listed || path.endsWith(".sql")) {
        seen.add(real);
        const result = stray(name(path), readFileSync(real));
        if (result) found.push(result);
      }
    } catch {
      // For example a broken link.
    }
  };
  for (const path of paths) visit(path, true);
  return found;
}
