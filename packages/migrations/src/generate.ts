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
  differences,
  fault,
  hash,
  reconstruct,
  type Snapshot,
} from "./schema.ts";

export type Options = {
  noRename?: boolean;
  rename?: string[];
  destructive?: boolean;
  preserve?: boolean;
  preview?: boolean;
  chooseRename?: (
    column: string,
    candidates: string[],
  ) => Effect.Effect<string | undefined, unknown>;
};
const identifier = /^[a-z_]\w*$/i;
export const changes = Effect.fn("Schema.changes")(function* (
  before: Snapshot,
  after: Snapshot,
  options: Options,
) {
  const drops: string[] = [],
    edits: string[] = [],
    views: string[] = [],
    risks: string[] = [];
  const hints = new Set(options.rename);
  for (const previous of before) {
    const next = after.find((t) => t.name === previous.name);
    if (next?.sql === previous.sql) continue;
    const name = previous.name;
    if (!identifier.test(name))
      return yield* fault(name, "Unsupported identifier.");
    if (previous.engine === "MaterializedView") {
      if (next && !options.preserve)
        return yield* fault(
          name,
          "View transformation changed. Review historical results and use --preserve-history --allow-destructive or create a side-by-side view.",
        );
      drops.push("DROP VIEW " + name + ";");
      risks.push(
        name +
          ": view replacement requires paused ingestion. Existing results remain unchanged.",
      );
      continue;
    }
    if (!next)
      return yield* fault(
        name,
        "Refusing automatic table deletion. Restore the definition or migrate data explicitly.",
      );
    if (previous.engine !== next.engine)
      return yield* fault(
        name,
        "Engine changes require a reviewed table rebuild.",
      );
    const oldCols = new Map(previous.columns),
      newCols = new Map(next.columns);
    const removed = previous.columns.filter(([c]) => !newCols.has(c));
    const added = new Map(next.columns.filter(([c]) => !oldCols.has(c)));
    for (const [c, type] of previous.columns) {
      if (!identifier.test(c))
        return yield* fault(name, "Unsupported column identifier.");
      if (newCols.has(c) && newCols.get(c) !== type)
        return yield* fault(
          name + "." + c,
          "Type changes can rewrite data. Plan a replacement column and backfill.",
        );
    }
    for (const [c, type] of removed) {
      const prefix = name + "." + c + "=";
      let hint = [...hints].find((h) => h.startsWith(prefix));
      if (!hint && !options.noRename && options.chooseRename) {
        const candidates = [...added]
          .filter(([, t]) => t === type)
          .map(([n]) => n);
        const choose = options.chooseRename;
        if (candidates.length) {
          const answer = yield* choose(name + "." + c, candidates).pipe(
            Effect.mapError(() => fault(name, "Rename cancelled.")),
          );
          if (answer) hint = prefix + answer;
        }
      }
      if (hint) {
        const dest = hint
          .slice(prefix.length)
          .replace(new RegExp("^" + name + "\\."), "");
        if (!identifier.test(dest) || added.get(dest) !== type)
          return yield* fault(
            hint,
            "Rename requires a new column of the same type.",
          );
        hints.delete(hint);
        added.delete(dest);
        edits.push(
          "ALTER TABLE " + name + " RENAME COLUMN " + c + " TO " + dest + ";",
        );
      } else {
        const candidate = [...added].find(([, t]) => t === type);
        if (candidate && !options.noRename)
          return yield* fault(
            name + "." + c,
            "Possible rename. Specify --rename " +
              prefix +
              candidate[0] +
              " or use --no-rename to drop and add.",
          );
        risks.push(name + "." + c + ": stored values will be lost.");
        edits.push("ALTER TABLE " + name + " DROP COLUMN " + c + ";");
      }
    }
    for (const [c, type] of added) {
      if (!identifier.test(c))
        return yield* fault(name, "Unsupported column identifier.");
      edits.push("ALTER TABLE " + name + " ADD COLUMN " + c + " " + type + ";");
    }
  }
  for (const t of after) {
    const previous = before.find((o) => o.name === t.name);
    if (t.engine === "MaterializedView" && previous?.sql !== t.sql)
      views.push(t.sql);
    else if (!previous) edits.push(t.sql);
  }
  if (hints.size)
    return yield* fault(
      "rename",
      "Unused rename hints: " + [...hints].join(", "),
    );
  const sql = [...drops, ...edits, ...views];
  if (risks.length && !options.destructive && !options.preview)
    return yield* fault(
      "generation",
      risks.join(" ") + " Review with --preview then pass --allow-destructive.",
    );
  return { sql, risks };
});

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
  return result;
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
  const desired = revert
    ? previous
    : yield* definitions(resolve(root, "..", "schema"));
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
  if (!(yield* fs.exists(dir))) return;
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
