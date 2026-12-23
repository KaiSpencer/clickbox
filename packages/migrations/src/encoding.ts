import { readBytes } from "@clickbox/core/data-file";
import { isUtf8 } from "node:buffer";
import { readdirSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { fault } from "./changes.ts";

/** A file with a byte that is not UTF-8, and where the first one is. */
export type Stray = { readonly file: string; readonly at: string };

/**
 * As text, a byte that is not UTF-8 becomes "\uFFFD", and ClickHouse would
 * store that. Nothing that reads SQL refuses this, because a commit that is
 * only compared with can have it. Each command looks for it once instead.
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
      return { file, at: `${byte} at line ${line}, column ${column}` };
    }
    if (lead === 0x0a || (lead === 0x0d && bytes[i + 1] !== 0x0a)) {
      line++;
      column = 0;
    }
    i += length;
  }
}

export const advice =
  "Write the byte as an escape such as \\xFF in a string, or save the file as UTF-8. If it is a migration or backfill that has already run, repair it with the command in https://clickbox.dev/docs/migrations/#files-that-are-not-utf-8 instead.";

/** One error that names all of these files, or nothing without any. */
export function refusal(strays: readonly (Stray | undefined)[]) {
  const [first, ...others] = strays.filter((s) => s !== undefined);
  if (!first) return undefined;
  const also = others.map(({ file, at }) => `${file} (${at})`).join(", ");
  return fault(
    first.file,
    `The byte ${first.at} is not UTF-8. ` +
      (also && `The same is wrong in ${also}. `) +
      advice,
  );
}

// Whoever reads a file or directory that this cannot read reports why.
const names = (directory: string, recursive = false) => {
  try {
    return readdirSync(directory, { recursive }).map(String).sort();
  } catch {
    return [];
  }
};

/**
 * Every such SQL file in the four directories that commands read, named from
 * the project. A file that is saved between this and the read is missed.
 */
export function strayFiles(migrations: string) {
  const project = dirname(migrations);
  const files = names(migrations)
    // Clickbox does not read hidden files there.
    .filter((name) => !name.startsWith("."))
    .flatMap((name) =>
      names(join(migrations, name))
        .filter((file) => !file.startsWith(".") && file.endsWith(".sql"))
        .map((file) => join(migrations, name, file)),
    );
  for (const name of ["schema", "external"])
    for (const file of names(join(project, name), true))
      if (file.endsWith(".sql")) files.push(join(project, name, file));
  for (const name of names(join(project, "backfills")))
    for (const file of ["backfill.sql", "verify.sql"])
      files.push(join(project, "backfills", name, file));
  return [...new Set(files)].flatMap((path) => {
    const file = path.slice(join(project, sep).length).split(sep).join("/");
    try {
      return stray(file, readBytes(path)) ?? [];
    } catch {
      return [];
    }
  });
}
