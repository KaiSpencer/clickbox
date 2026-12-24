import { resolve } from "node:path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import {
  createMigration,
  externalSteps,
  initialize,
  load,
  readSteps,
  type MigrationSteps,
} from "./source.ts";
import {
  align,
  asShown,
  definitions,
  desiredDirectory,
  differences,
  fault,
  hash,
  inOrder,
  reconstruct,
  reconstructChecked,
  type Snapshot,
} from "./schema.ts";

import { takenAway } from "@clickbox/core/dictionary";
import { parseSql } from "@clickbox/core/parser";
import { declaredViews, invokerViews } from "./definition.ts";
import { checkStated, lastViews } from "./view-security.ts";
import { assignedSettings, mergeMode, projections } from "./facts.ts";
import { changesParts, classify, keptTables, singleSteps } from "./model.ts";
import { byHand, hiddenReason, hidingValues } from "./hidden.ts";
import { dictionaryOf, usedDictionaries } from "./order.ts";
import { noDelete, validateReplay, wrongProjections } from "./validate.ts";
import {
  InvalidMigration,
  unsupportedChange,
  verifiedPlan,
  type Options,
} from "./changes.ts";
export type { Options };

export const parseChanges = Effect.fn("Schema.parseChanges")(function* (
  sql: string[],
  file = "migration.sql",
) {
  const fs = yield* FileSystem.FileSystem;
  const temp = yield* fs.makeTempDirectoryScoped();
  yield* fs.writeFileString(resolve(temp, file), sql.join("\n\n") + "\n");
  return yield* readSteps(temp, [[file]]);
});

// Statements parsed from a temporary file have no path an operator can open.
// Report their faults against the object of the nth statement instead.
export const nameFaults =
  (file: string, names: readonly string[]) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.mapError(effect, (error) => {
      if (!(error instanceof InvalidMigration)) return error;
      const [, path, ordinal] = error.path.match(/^(.*?)(?:#(\d+))?$/) ?? [];
      // Without an ordinal the file held one statement, or could not be split.
      const index = ordinal ? Number(ordinal) - 1 : names.length === 1 ? 0 : -1;
      const name = path === file && names[index];
      return name ? (fault(name, error.reason) as E) : error;
    });

/**
 * Every statement that Clickbox derives from two sets of definitions comes from
 * here, for a migration, a live database or `clickbox dev`.
 */
export const verifiedChanges = Effect.fn("Schema.verifyChanges")(function* (
  history: MigrationSteps,
  before: Snapshot,
  after: Snapshot,
  options: Options,
  rebuild: (
    steps: MigrationSteps,
    unapplied: MigrationSteps,
  ) => ReturnType<typeof reconstruct>,
  // What to do if ClickHouse hides a value that a statement needs.
  advice: string,
  droppedViews: ReadonlySet<string> = new Set(),
  // What the caller runs instead of a planned statement.
  instead: (step: MigrationSteps[number]) => string | undefined = () =>
    undefined,
) {
  const verified = yield* verifiedPlan(before, after, options, (result) =>
    Effect.gen(function* () {
      const parsed = result.sql.length
        ? yield* Effect.scoped(parseChanges(result.sql))
        : [];
      // Replay could fail without saying why. No other order helps either.
      const hiding = yield* hidingValues(
        parsed.map((s) => ({ target: s.target, sql: instead(s) ?? s.sql })),
      );
      if (hiding.length)
        return { hiding: [...new Set(hiding.map((s) => s.target))] };
      const named = nameFaults(
        "migration.sql",
        parsed.map((s) => s.target),
      );
      const replay = [
        ...history,
        ...parsed.filter(
          (s) => s.kind !== "dropView" || !droppedViews.has(s.target),
        ),
      ];
      // An accepted live schema can use another server's rendering.
      const rebuilt = yield* align(
        after,
        yield* asShown(yield* named(rebuild(replay, parsed)), after),
        replay,
        "second",
      );
      const mismatch = differences(after, rebuilt);
      for (const { name } of mismatch) {
        const sql = (tables: Snapshot) =>
          tables.find((t) => t.name === name)?.sql;
        const { reason } = yield* unsupportedChange(
          sql(rebuilt) ?? "",
          sql(after) ?? "",
        );
        if (reason) return yield* fault(name, reason);
      }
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
      const reviewed = yield* named(validateReplay(replay));
      if (reviewed.unmet) return yield* named(Effect.fail(reviewed.unmet));
      const notes = parsed.flatMap(({ path, target }) =>
        [
          ...(reviewed.notes.get(path) ?? []),
          ...(reviewed.undeletable.has(path) ? [noDelete(target)] : []),
        ].map((note) => target + ": " + note),
      );
      return {
        ...result,
        risks: [...new Set([...result.risks, ...notes])],
        changes: parsed.map((s) => ({
          ...classify(s, reviewed),
          ...(instead(s) && { sql: instead(s)! }),
          before: before.find((t) => t.name === s.target)?.sql,
          after: after.find(
            (t) => t.name === (s.kind === "renameTable" ? s.to : s.target),
          )?.sql,
        })),
      };
    }),
  );
  if (verified.hiding)
    return yield* fault(verified.hiding.join(", "), hiddenReason(advice));
  return verified;
});

/**
 * The desired definitions with the old tables that rebuilds have kept. Nobody
 * writes these in schema/, and they stay until somebody drops one by name.
 */
export const withKept = Effect.fn("Schema.withKept")(function* (
  desired: MigrationSteps,
  history: MigrationSteps,
  before: Snapshot,
  { dropTable = [], renameTable = [], dropDictionary = [] }: Options = {},
) {
  // A missing file alone never removes a dictionary.
  for (const { name, engine, sql } of before)
    if (
      engine === "Dictionary" &&
      !dropDictionary.includes(name) &&
      !desired.some((s) => s.target === name)
    )
      return yield* fault(
        name,
        `Your migrations create the dictionary ${name}, but schema/ has no file for it. Add this to schema/, or run migrate generate with --drop-dictionary ${name} to drop it:\n${sql}`,
      );
  const leaving = new Set([
    ...dropTable,
    ...renameTable.map((hint) => hint.split("=")[0]),
    ...desired.map((s) => s.target),
  ]);
  const kept = keptTables(history);
  const tables = before.filter((t) => kept.has(t.name) && !leaving.has(t.name));
  if (!tables.length) return desired;
  const steps = yield* Effect.scoped(
    parseChanges(tables.map((t) => t.sql.replace(/;?\s*$/, ";"))),
  );
  return yield* inOrder([...steps, ...desired]);
});

// The file of a view can have any name, so give the view in the reason.
const namesView = (desired: MigrationSteps) =>
  Effect.mapError(<E>(error: E) => {
    if (!(error instanceof InvalidMigration)) return error;
    const step = desired.find((s) => s.path === error.path);
    return step?.kind === "ordinaryView" &&
      // The error can also be about a view in another statement.
      !/^View \w+ /.test(error.reason)
      ? fault(error.path, `View ${step.target}: ${error.reason}`)
      : error;
  });

// Replay would only say that a table is unknown.
const checkSources = Effect.fn("Schema.checkSources")(function* (
  root: string,
  desired: MigrationSteps,
) {
  const known = new Set(
    [...desired, ...(yield* externalSteps(root))].map((s) => s.target),
  );
  const { ordinary } = yield* validateReplay(desired);
  for (const { path, target } of desired)
    for (const name of ordinary.get(path)?.reads?.tables ?? [])
      if (!known.has(name))
        return yield* fault(
          target,
          `The view reads ${name}, which schema/ does not define. Change or remove the view too, or keep ${name}.`,
        );
});

// What uses a dictionary before and after the revert has to find the same there.
// Generate would only say that it knows no order.
const checkRevertedUses = Effect.fn("Schema.checkRevertedUses")(function* (
  name: string,
  before: Snapshot,
  after: Snapshot,
) {
  for (const old of before) {
    const next = after.find((t) => t.name === old.name);
    if (old.engine !== "Dictionary" || !next || next.sql === old.sql) continue;
    const [was, is] = yield* Effect.forEach([old, next], ({ sql, columns }) =>
      dictionaryOf(sql, new Map(columns)),
    );
    if (!was || !is) continue;
    const taken = takenAway(was, is);
    for (const user of before) {
      const kept = after.find((t) => t.name === user.name);
      const [now, then] = yield* Effect.forEach([user.sql, kept?.sql], (sql) =>
        sql === undefined
          ? Effect.succeed(undefined)
          : Effect.map(usedDictionaries(sql), (uses) => uses.get(old.name)),
      );
      if (!now || !then) continue;
      const attribute = [...now].find(
        (a) => then.has(a) && taken.attributes.has(a),
      );
      const { was, is } = taken.attributes.get(attribute ?? "") ?? {};
      if (taken.key || attribute !== undefined)
        return yield* fault(
          name,
          `Cannot revert ${name}, because ${user.name} uses the dictionary ${old.name}, and ` +
            (taken.key
              ? "its key, range or kind of layout would change."
              : `its attribute ${attribute} would ${is === undefined ? "go away" : `change from ${was} to ${is}`}.`) +
            " Remove that use in a migration first.",
        );
    }
  }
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
    (yield* validateReplay(history).pipe(
      Effect.map(({ absent }) =>
        singleSteps(history).some(
          (s) =>
            s.path.startsWith(name + "/") &&
            (s.kind === "dropTable" || s.kind === "dropColumn") &&
            !absent.has(s.path),
        ),
      ),
    ))
  )
    return yield* fault(
      name,
      "Cannot recover dropped values. Restore data explicitly and create a forward migration.",
    );
  // Both tables can have new rows since, and equal definitions show no change.
  if (
    revert &&
    history.some(
      (s) => s.path.startsWith(name + "/") && s.kind === "exchangeTables",
    )
  )
    return yield* fault(
      name,
      "Cannot revert EXCHANGE TABLES automatically, because rows written since the swap would be left in the other table. Compare both tables, then write a new migration that swaps them back.",
    );
  if (
    revert &&
    history.every((s) => !s.path.startsWith(name + "/") || changesParts(s.kind))
  )
    return yield* fault(
      name,
      "This migration changes no definition, so there is nothing to revert. To undo MATERIALIZE PROJECTION, write a migration with CLEAR PROJECTION, and the other way round.",
    );
  const desired = revert
    ? // They change no definition, and can name a projection that goes away.
      previous.filter((s) => !changesParts(s.kind))
    : yield* withKept(
        yield* definitions(yield* desiredDirectory(root)),
        history,
        before,
        options,
      );
  if (!revert) {
    yield* checkSources(root, desired).pipe(namesView(desired));
    const lost = yield* checkStated(desired, [
      ...before,
      ...lastViews(history),
    ]);
    if (lost) return yield* fault(lost.path, lost.reason);
  }
  const after = yield* reconstructChecked(desired, root).pipe(
    namesView(desired),
    Effect.mapError((error) => {
      const later =
        revert &&
        error instanceof InvalidMigration &&
        desired.find((s) => s.path === error.path);
      return later
        ? fault(
            later.path,
            `Cannot revert ${name}, because this later statement for ${later.target} needs it. ${error.reason.replace(/^Unsupported embedded replay\. /, "")}`,
          )
        : error;
    }),
  );
  if (revert) yield* checkRevertedUses(name, before, after);
  // Published migrations may still have this, so nothing else refuses it.
  if (!revert)
    for (const table of after) {
      if (before.some((t) => t.name === table.name && t.sql === table.sql))
        continue;
      const ast = yield* parseSql(table.sql).pipe(Effect.option);
      if (
        ast._tag === "Some" &&
        projections(ast.value).size &&
        assignedSettings(ast.value).get(mergeMode) === "ignore"
      )
        return yield* fault(
          table.name,
          `${wrongProjections} Use 'rebuild' or 'drop' instead.`,
        );
    }
  const result = yield* verifiedChanges(
    history,
    before,
    after,
    {
      ...options,
      rebuilds: !revert,
      // A view can be older than a column of its table, and its query alone
      // would not give the columns that it had.
      declaredViews: revert
        ? new Set(after.map((t) => t.name))
        : yield* declaredViews(desired),
      invokerViews: yield* invokerViews(desired),
    },
    (steps, unapplied) => reconstruct(steps, root, root, unapplied),
    byHand,
  );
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
  // The cache is a file in the project.
  useCache = true,
) {
  const fs = yield* FileSystem.FileSystem;
  const dir = resolve(root, "..", "schema");
  // A migrations directory named schema has no saved schema beside it.
  if (dir === resolve(root) || !(yield* fs.exists(dir))) return false;
  const saved = yield* definitions(dir);
  const current = yield* reconstructChecked(history, root, useCache);
  const desired = yield* withKept(saved, history, current);
  const delta = differences(
    current,
    yield* reconstruct(desired, useCache ? root : undefined, root),
  );
  if (delta.length)
    return yield* fault(
      delta.map((d) => d.name).join(", "),
      "Desired schema differs from migration history. If you accepted live changes, update schema/ to match first. Otherwise run clickbox migrate generate <name> --preview.",
    );
  return true;
});
