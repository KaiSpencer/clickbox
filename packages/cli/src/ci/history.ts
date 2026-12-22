type Steps = readonly { readonly path: string; readonly digest: string }[];

// One digest covers every file of a migration directory.
const directories = (steps: Steps) =>
  new Map(steps.map((s) => [s.path.split("/")[0]!, s.digest]));

/**
 * Changes to migrations that `migrate apply` refuses on a database which has
 * already run the migrations of the base branch.
 */
export function historyFaults(
  // Where the branch started, the branch itself, and the base branch now.
  start: Steps,
  branch: Steps,
  tip: Steps,
) {
  const before = directories(start);
  const after = directories(branch);
  const now = directories(tip);
  const faults: { migration: string; message: string }[] = [];
  const restore =
    " Databases that already ran it will refuse to deploy. Restore it and add a new migration instead.";
  for (const [migration, digest] of before) {
    // The base branch made the same change.
    if (after.get(migration) === now.get(migration)) continue;
    if (after.get(migration) !== digest)
      faults.push({
        migration,
        message:
          "This migration was " +
          (after.has(migration) ? "edited" : "removed") +
          ", but it is already on the base branch." +
          restore,
      });
  }
  const newest = [...now.keys()].sort().at(-1);
  for (const [migration, digest] of after) {
    if (before.has(migration)) continue;
    if (now.has(migration)) {
      if (now.get(migration) !== digest)
        faults.push({
          migration,
          message:
            "The base branch has a different migration with this name. Rename this directory with a later timestamp.",
        });
    } else if (newest && migration < newest)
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
