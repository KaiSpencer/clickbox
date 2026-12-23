import {
  InvalidMigration,
  migrationFiles,
  type MigrationSteps,
  readSteps,
} from "@clickbox/migrations/source";
import * as Effect from "effect/Effect";
import { existsSync, readdirSync } from "node:fs";

export const isMigration = (name: string) => /^\d{14}_[a-z0-9_]+$/.test(name);

// Undefined for a migration that no database can have run, because Clickbox
// cannot read it.
type Digests = ReadonlyMap<string, string | undefined>;

/** The statements of each migration. One invalid one does not hide the others. */
export const readHistory = Effect.fn("CI.history")(function* (
  directory: string,
) {
  const found = new Map<string, MigrationSteps | undefined>();
  if (!existsSync(directory)) return found;
  for (const name of readdirSync(directory).filter(isMigration).sort()) {
    const result = yield* Effect.result(
      Effect.gen(function* () {
        const files = yield* migrationFiles(directory, name);
        return yield* readSteps(directory, [files], true);
      }),
    );
    if (result._tag === "Success") found.set(name, result.success);
    else if (result.failure instanceof InvalidMigration)
      found.set(name, undefined);
    else return yield* Effect.fail(result.failure);
  }
  return found;
});

/** The digest of each migration, as `migrate apply` records it. */
export const digests = (
  history: ReadonlyMap<string, MigrationSteps | undefined>,
): Digests =>
  new Map([...history].map(([n, steps]) => [n, steps?.[0]?.digest]));

/**
 * Changes to migrations that `migrate apply` refuses on a database which has
 * already run the migrations of the base branch.
 */
export function historyFaults(
  // Where the branch started, the branch itself, and the base branch now.
  before: Digests,
  after: Digests,
  now: Digests,
) {
  const faults: { migration: string; message: string }[] = [];
  const restore =
    " Databases that already ran it will refuse to deploy. Restore it and add a new migration instead.";
  for (const [migration, digest] of before) {
    // Unless the base branch has repaired it since, nothing deployed it.
    if (
      digest === undefined &&
      (after.has(migration) || now.get(migration) === undefined)
    )
      continue;
    // The base branch made the same change.
    if (after.get(migration) === now.get(migration)) continue;
    if (!after.has(migration) || after.get(migration) !== digest)
      faults.push({
        migration,
        message:
          "This migration was " +
          (after.has(migration) ? "edited" : "removed") +
          ", but it is already on the base branch." +
          restore,
      });
  }
  const timestamp = (migration: string) => migration.split("_")[0];
  const newest = [...now.keys()]
    .filter((migration) => now.get(migration) !== undefined)
    .sort()
    .at(-1);
  for (const [migration, digest] of after) {
    // A repair of an unreadable migration counts as new, unless the base
    // branch still waits for one. Until then nothing deploys from there, so
    // its later migrations do not make the repair too late.
    if (
      before.has(migration) &&
      (before.get(migration) !== undefined ||
        digest === undefined ||
        (now.has(migration) && now.get(migration) === undefined))
    )
      continue;
    const twin = [...now.keys()].find(
      (other) =>
        other !== migration &&
        !before.has(other) &&
        !after.has(other) &&
        timestamp(other) === timestamp(migration),
    );
    if (now.has(migration)) {
      if (now.get(migration) !== digest)
        faults.push({
          migration,
          message:
            "The base branch has a different migration with this name. Rename this directory with a later timestamp.",
        });
    } else if (twin)
      faults.push({
        migration,
        message:
          "The base branch has " +
          twin +
          " with the same timestamp. Rename this directory with a later timestamp.",
      });
    else if (newest && migration < newest)
      faults.push({
        migration,
        message:
          "This migration sorts before " +
          newest +
          ", which is already on the base branch. Databases that already ran that one will refuse to deploy. Rename this directory with a later timestamp.",
      });
  }
  return faults;
}
