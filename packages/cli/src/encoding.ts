import { strays } from "@clickbox/migrations/encoding";
import { basename, dirname, resolve } from "node:path";
import { display, type project } from "./discovery.ts";

/** Every SQL file of the project with a byte that is not UTF-8. */
export function encodingWarnings(
  { root, config, migrations }: ReturnType<typeof project>,
  queries: readonly string[],
  benchmarks = "benchmarks",
) {
  const dump = process.env.CLICKBOX_SCHEMA;
  return strays(
    [
      migrations,
      ...["schema", "external", "backfills", "seed"].map((name) =>
        resolve(migrations, "..", name),
      ),
      resolve(root, benchmarks),
      ...(dump ? [resolve(config ? dirname(config) : root, dump)] : []),
      ...queries,
    ],
    (path) => display(root, path),
    // Clickbox does not read these.
    (path) =>
      basename(path).startsWith(".") && path.startsWith(resolve(migrations)),
  );
}
