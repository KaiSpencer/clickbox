import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { Snapshot } from "./schema.ts";

export class InvalidMigration extends Schema.TaggedError<InvalidMigration>()(
  "InvalidMigration",
  { path: Schema.String, reason: Schema.String },
) {
  get file() {
    return this.path.replace(/#\d+$/, "");
  }
  get message() {
    return this.path + ": " + this.reason;
  }
}

export const fault = (path: string, reason: string) =>
  new InvalidMigration({ path, reason });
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
