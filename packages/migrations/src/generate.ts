import { resolve } from "node:path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import {
  createMigration,
  initialize,
  load,
  readSteps,
  type MigrationSteps,
} from "./source.ts";
import {
  definitions,
  desiredDirectory,
  differences,
  fault,
  hash,
  reconstruct,
  type Snapshot,
} from "./schema.ts";

import { classify } from "./model.ts";
import { validateReplay } from "./validate.ts";
import { changes, type Options } from "./changes.ts";
export { changes, type Options };

export const parseChanges = Effect.fn("Schema.parseChanges")(function* (
  sql: string[],
) {
  const fs = yield* FileSystem.FileSystem;
  const temp = yield* fs.makeTempDirectoryScoped();
  yield* fs.writeFileString(
    resolve(temp, "migration.sql"),
    sql.join("\n\n") + "\n",
  );
  return yield* readSteps(temp, [["migration.sql"]]);
});

export const verifiedChanges = Effect.fn("Schema.verifyChanges")(function* (
  history: MigrationSteps,
  before: Snapshot,
  after: Snapshot,
  options: Options,
  root?: string,
) {
  const result = yield* changes(before, after, options);
  const parsed = result.sql.length
    ? yield* Effect.scoped(parseChanges(result.sql))
    : [];
  const rebuilt = yield* reconstruct([...history, ...parsed], undefined, root);
  const mismatch = differences(after, rebuilt);
  if (mismatch.length)
    return yield* fault(
      mismatch.map((m) => m.name).join(", "),
      "Cannot reproduce the desired schema exactly. Check column order, sorting keys and unsupported changes.",
    );
  // Check the independently inspected column metadata as well as rendered SQL.
  if (
    after.some(
      (t) =>
        hash(t.columns) !==
        hash(rebuilt.find((r) => r.name === t.name)?.columns),
    )
  )
    return yield* fault(
      "generation",
      "Replaying the candidate produced different column names, order or types.",
    );
  const { rewrites } = yield* validateReplay([...history, ...parsed]);
  return {
    ...result,
    changes: parsed.map((s) => ({
      ...classify(s, rewrites.has(s.path)),
      before: before.find((t) => t.name === s.target)?.sql,
      after: after.find(
        (t) => t.name === (s.kind === "renameTable" ? s.to : s.target),
      )?.sql,
    })),
  };
});

export const generate = Effect.fn("Schema.generate")(function* (
  root: string,
  name: string,
  options: Options,
  revert = false,
) {
  const fs = yield* FileSystem.FileSystem;
  const history = (yield* fs.exists(root)) ? yield* load(root) : [];
  if (history.length === 0 && revert)
    return yield* fault(root, "Nothing to revert.");
  const before = yield* reconstruct(history, root);
  const previous = history.filter((s) => !s.path.startsWith(name + "/"));
  if (
    revert &&
    (previous.length === history.length ||
      history.some((s) => s.path.startsWith(name + "/") && s.kind === "insert"))
  )
    return yield* fault(
      name,
      "Expected an existing schema-only migration. Data writes have no automatic inverse.",
    );
  if (
    revert &&
    history.some(
      (s) =>
        s.path.startsWith(name + "/") &&
        (s.kind === "dropTable" || s.kind === "dropColumn"),
    )
  )
    return yield* fault(
      name,
      "Cannot recover dropped values. Restore data explicitly and create a forward migration.",
    );
  const desired = revert
    ? previous
    : yield* definitions(yield* desiredDirectory(root));
  const after = yield* reconstruct(desired, root);
  const result = yield* verifiedChanges(history, before, after, options, root);
  if (!result.sql.length || options.preview) return { ...result, path: null };
  if (!history.length) yield* initialize(root);
  const path = yield* createMigration(
    root,
    revert ? "revert_" + name : name,
    result.sql.join("\n\n") + "\n",
  );
  return { ...result, path };
});
export const approval = (id: string, steps: MigrationSteps, target: string) =>
  hash([id, target, steps.map((s) => [s.path, s.digest])]).slice(0, 20);

export const checkDesired = Effect.fn("Schema.checkDesired")(function* (
  root: string,
  history: MigrationSteps,
) {
  const fs = yield* FileSystem.FileSystem;
  const dir = resolve(root, "..", "schema");
  // A migrations directory named schema has no saved schema beside it.
  if (dir === resolve(root) || !(yield* fs.exists(dir))) return;
  const desired = yield* definitions(dir);
  const delta = differences(
    yield* reconstruct(history, undefined, root),
    yield* reconstruct(desired, undefined, root),
  );
  if (delta.length)
    return yield* fault(
      delta.map((d) => d.name).join(", "),
      "Desired schema differs from migration history. If you accepted live changes, update schema/ to match first. Otherwise run clickbox migrate generate <name> --preview.",
    );
});
