import { editorTokens } from "@clickbox/core/lexer";
import * as Effect from "effect/Effect";
import { effective } from "./catalog.ts";
import { fault, type InvalidMigration } from "./changes.ts";
import { splice } from "./definition.ts";
import { exchange } from "./model.ts";
import type { Snapshot } from "./schema.ts";
import { storedView } from "./objects.ts";
import type { MigrationSteps } from "./source.ts";

type Step = MigrationSteps[number];

// One server without Keeper, such as chDB, cannot create these tables. Replay
// uses the engine without the prefix, and gives the name back afterwards.
const engine =
  /^Replicated((?:Replacing|Summing|Aggregating|Collapsing|VersionedCollapsing)?MergeTree)$/;
export const isReplicated = (name: string) => engine.test(name);

/**
 * Where CREATE TABLE names its engine: the first ENGINE after the columns. The
 * same goes for a view that keeps its own rows, whose definition has both.
 */
const engineAt = Effect.fn("Replicated.engineAt")(function* (sql: string) {
  const tokens = yield* editorTokens(sql);
  let depth = 0;
  let columns = false;
  const at = tokens.findIndex((t) => {
    if (t.text === "(") depth++;
    if (t.text === ")" && !--depth) columns = true;
    return columns && !depth && t.word && t.text.toUpperCase() === "ENGINE";
  });
  if (at < 0) return undefined;
  const index = at + (tokens[at + 1]?.text === "=" ? 2 : 1);
  return tokens[index] && { tokens, index, name: tokens[index].text };
});

/**
 * This CREATE TABLE with the engine that one server can run, or nothing if its
 * engine is not replicated. `keeper` tells whether it names its own path and
 * replica, which this removes.
 */
export const plainTable = Effect.fn("Replicated.plainTable")(function* (
  step: Step,
) {
  if (step.kind !== "create" || !/Replicated\w*MergeTree/.test(step.sql))
    return undefined;
  const found = yield* engineAt(step.sql).pipe(
    Effect.mapError(() =>
      fault(step.path, "Invalid replicated table definition."),
    ),
  );
  const plain = engine.exec(found?.name ?? "")?.[1];
  if (!found || !plain) return undefined;
  const { tokens, index } = found;
  const { begin, end } = tokens[index]!;
  const part = (offset: number) => tokens[index + offset]?.text ?? "";
  const result = { path: step.path, engine: found.name, plain };
  let depth = 0;
  const close = tokens.findIndex((t, i) => {
    if (i <= index) return false;
    if (t.text === "(") depth++;
    if (t.text === ")") depth--;
    return !depth;
  });
  // Empty without parentheses, because the first token closes nothing then.
  const args = tokens.slice(index + 2, close);
  if (part(1) !== "(" || !part(2).startsWith("'"))
    return {
      ...result,
      // Columns need no text, and the plain engine takes no arguments at all.
      keeper:
        plain === "MergeTree"
          ? args.length > 0
          : args.some((t) => t.text.startsWith("'")),
      sql: splice(step.sql, [begin, end], plain),
    };
  if (
    part(3) !== "," ||
    !part(4).startsWith("'") ||
    ![",", ")"].includes(part(5))
  )
    return yield* fault(
      step.path,
      "Expected two literal replication arguments.",
    );
  const more = part(5) === "," ? tokens[index + 6] : undefined;
  return {
    ...result,
    keeper: true,
    sql: splice(
      step.sql,
      [begin, more?.begin ?? tokens[index + 5]!.end],
      plain + (more ? "(" : ""),
    ),
  };
});

/**
 * A view without a TO table keeps its rows in a hidden table. Clickbox cannot
 * create or change either, so it does not take over a replicated one.
 */
const refuseHidden = Effect.fn("Replicated.refuseHidden")(function* (
  path: string,
  view: string,
  sql: string,
) {
  const name = (yield* engineAt(sql).pipe(
    Effect.mapError(() => fault(path, "Invalid materialized view.")),
  ))?.name;
  if (name && isReplicated(name))
    return yield* fault(
      path,
      `${view} is a materialized view that keeps its own rows in a table with the engine ${name}, which Clickbox does not support. Create a table with that engine and a materialized view with TO that writes to it.`,
    );
});

/**
 * These steps as one server can run them. Refuses what Clickbox could not deploy
 * to replicated tables even later: offline checks of other tools' projects use
 * adaptLocal, which accepts more.
 */
export const plainSteps = Effect.fn("Replicated.plainSteps")(function* (
  steps: MigrationSteps,
) {
  const plain: Step[] = [];
  for (const step of steps) {
    if (step.kind === "storedView")
      yield* refuseHidden(step.path, step.target, step.sql);
    const table = yield* plainTable(step);
    if (table?.keeper)
      return yield* fault(
        step.path,
        `Table ${step.target} has its own path or replica name in Keeper. Clickbox supports only the ones that ClickHouse chooses, so write ENGINE = ${table.engine} without them. Keep other arguments, such as a version column.`,
      );
    plain.push(table ? { ...step, sql: table.sql } : step);
  }
  yield* replicatedTables(steps);
  return plain;
});

/** The replicated tables that exist after these steps, with their engines. */
const replicatedTables = Effect.fn("Replicated.tables")(function* (
  steps: MigrationSteps,
): Effect.fn.Return<Map<string, string>, InvalidMigration> {
  const tables = new Map<string, string>();
  if (!steps.some((s) => /Replicated\w*MergeTree/.test(s.sql))) return tables;
  for (const step of effective(steps)) {
    if (step.kind === "create") {
      const table = yield* plainTable(step);
      if (table) tables.set(step.target, table.engine);
    }
    if (step.kind === "dropTable") tables.delete(step.target);
    if (step.kind === "renameTable") {
      const name = tables.get(step.target);
      tables.delete(step.target);
      if (name) tables.set(step.to, name);
    }
    if (step.kind === "exchangeTables") {
      if (tables.has(step.target) || tables.has(step.to))
        return yield* fault(
          step.path,
          `Clickbox does not support EXCHANGE TABLES for replicated tables, such as ${tables.has(step.target) ? step.target : step.to}. Stop reads and writes, then use RENAME TABLE for both tables instead.`,
        );
      exchange(tables, step.target, step.to);
    }
    if (step.kind === "view" && step.replaces && tables.has(step.destination))
      return yield* fault(
        step.path,
        `View ${step.target} replaces the replicated table ${step.destination} on every refresh, which Clickbox does not support. Use REFRESH with APPEND instead.`,
      );
  }
  return tables;
});

/** Gives tables that were replayed with plainSteps their replicated engine. */
export const withReplicated = Effect.fn("Replicated.restore")(function* (
  snapshot: Snapshot,
  steps: MigrationSteps,
) {
  const tables = yield* replicatedTables(steps);
  if (!tables.size) return snapshot;
  return yield* Effect.forEach(snapshot, (table) =>
    Effect.gen(function* () {
      const name = tables.get(table.name);
      if (!name) return table;
      const found = yield* engineAt(table.sql).pipe(Effect.orDie);
      if ("Replicated" + found?.name !== name)
        return yield* fault(table.name, "Cannot verify table engine.");
      const { begin, end } = found!.tokens[found!.index]!;
      return {
        ...table,
        engine: name,
        sql: splice(table.sql, [begin, end], name),
      };
    }),
  );
});

/** Clickbox can plan changes to these tables, and does not send any yet. */
export const refuseReplicated = Effect.fn("Replicated.refuse")(function* (
  tables: readonly {
    readonly path: string;
    readonly name: string;
    readonly engine: string;
  }[],
) {
  const table = tables.find((t) => isReplicated(t.engine));
  if (table)
    return yield* fault(
      table.path,
      `Clickbox cannot change a database with replicated tables yet, and ${table.name} uses ${table.engine}. It can only check such definitions, generate migrations for them and export them from a server. See https://clickbox.dev/docs/migration-reference#replicated-tables`,
    );
});
/** The same for the live tables, and for views with a hidden one. */
export const refuseReplicatedLive = Effect.fn("Replicated.refuseLive")(
  function* (tables: Snapshot) {
    yield* refuseReplicated(tables.map((t) => ({ ...t, path: t.name })));
    for (const { name, engine, sql } of tables)
      if (engine === storedView) yield* refuseHidden(name, name, sql);
  },
);
export const refuseReplicatedSteps = Effect.fn("Replicated.refuseSteps")(
  function* (steps: MigrationSteps) {
    // What will never work goes first, because its message says what to change.
    yield* plainSteps(steps);
    for (const step of steps) {
      const table = yield* plainTable(step);
      if (table)
        yield* refuseReplicated([
          { path: step.path, name: step.target, engine: table.engine },
        ]);
    }
  },
);

/** A view could miss rows of these, which can arrive through another replica. */
export const refuseExternal = Effect.fn("Replicated.refuseExternal")(function* (
  external: MigrationSteps,
) {
  for (const step of external) {
    const table = yield* plainTable(step);
    if (table)
      return yield* fault(
        step.path,
        `Clickbox cannot use replicated external tables yet, and ${step.target} uses ${table.engine}.`,
      );
  }
});
