import { NotUtf8, notUtf8 } from "@clickbox/core/data-file";
import { fault } from "@clickbox/migrations/changes";
import { lstatSync, readdirSync, statSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import * as Effect from "effect/Effect";
import { database } from "./schema.ts";
import { extensions, fixtureFile, inserts, type Insert } from "../fixtures.ts";

/** What a SELECT with `{offset}` and `{size}` generates. */
const generated = 1000;

export type Seed = {
  /** For messages, such as `seed/events.sql`. */
  readonly path: string;
  readonly table: string;
  readonly inserts: readonly Insert[];
};

const directory = (migrations: string) => join(dirname(migrations), "seed");
const names = (path: string) =>
  readdirSync(path)
    .filter((name) => !name.startsWith("."))
    .sort();

/**
 * Changes when a seed file does. Data files can be large, so this does not read
 * them. That is enough for a hint, and nothing else depends on it.
 */
export function seedKey(migrations: string) {
  const path = directory(migrations);
  try {
    return names(path)
      .map((name) => {
        const stat = statSync(join(path, name), { throwIfNoEntry: false });
        return [name, stat?.ino, stat?.size, stat?.mtimeMs].join(":");
      })
      .join("\n");
  } catch {
    return "";
  }
}

const quoted = (name: string) => (/^\w+$/.test(name) ? name : "`" + name + "`");

/** Read this before anything is deleted, so that a mistake costs nothing. */
export const readSeeds = Effect.fn("Dev.seeds")(function* (
  migrations: string,
  tables: readonly string[],
) {
  const path = directory(migrations);
  const seeds: Seed[] = [];
  const found = yield* Effect.try({
    try: () => (lstatSync(path, { throwIfNoEntry: false }) ? names(path) : []),
    catch: () => fault("seed", "Clickbox cannot read this directory."),
  });
  for (const name of found) {
    const shown = "seed/" + name;
    const table = /^(?:\d+_)?([a-zA-Z_]\w*)$/.exec(
      name.slice(0, -extname(name).length || undefined),
    )?.[1];
    if (!table || !extensions.includes(extname(name).slice(1)))
      return yield* fault(
        shown,
        "Expected <table>.sql, .csv, .jsonl, .ndjson or .parquet, with an optional number such as 01_ in front.",
      );
    if (!tables.includes(table))
      return yield* fault(shown, "There is no table " + table + " in schema/.");
    const file = join(path, name);
    const seed = yield* Effect.try({
      try: () => {
        if (!statSync(file).isFile()) throw Error("Not a file");
        return fixtureFile(table, file, generated);
      },
      catch: (error) =>
        fault(
          shown,
          error instanceof NotUtf8
            ? notUtf8([[shown, error.at]])
            : "Clickbox cannot read this file.",
        ),
    });
    const requests = yield* inserts(seed).pipe(
      Effect.mapError(() => fault(shown, "Clickbox cannot read this SQL.")),
    );
    for (const insert of requests)
      if (
        "sql" in insert &&
        insert.target &&
        (insert.target.at(-1) !== table ||
          insert.target.slice(0, -1).some((name) => name !== database))
      )
        return yield* fault(
          shown,
          `This INSERT is into ${insert.target.map(quoted).join(".")}, but the file is named after ${table}. Give the file the name of the table that it fills.`,
        );
    seeds.push({ path: shown, table, inserts: requests });
  }
  return seeds;
});
