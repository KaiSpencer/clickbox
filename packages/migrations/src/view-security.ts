import * as Effect from "effect/Effect";
import { parseSql } from "@clickbox/core/parser";
import {
  currentUser,
  invoker,
  materializedParts,
  ordinaryParts,
  writtenUser,
} from "./definition.ts";
import { queryReads, storedSources, trigger } from "./facts.ts";
import type { SecurityNote } from "./model.ts";
import { creates } from "./objects.ts";
import type { MigrationSteps } from "./source.ts";

// DEFINER and SQL SECURITY decide with whose rights ClickHouse runs the query of
// an ordinary view, so they decide who can read what. Clickbox accepts one way to
// write each case and never changes the case without saying so.

const form = (user: string) =>
  `DEFINER = ${writtenUser(user)} SQL SECURITY DEFINER`;
const unreadable =
  "Cannot read who runs this view. Write DEFINER and SQL SECURITY once, right after the column list, and the user without escapes.";

type Clause = {
  readonly security_type?: string;
  readonly is_definer_current_user?: boolean;
  readonly definer?: {
    readonly username?: {
      readonly type?: string;
      readonly name?: string;
      readonly value?: unknown;
    };
    readonly host_pattern?: unknown;
  };
};

/** Why Clickbox does not accept the clauses of this ordinary view, if so. */
export const securityProblem = Effect.fn("ViewSecurity.problem")(function* (
  sql: string,
  ast: unknown,
) {
  const parts = yield* ordinaryParts(sql);
  const { sql_security: clause } = ast as { readonly sql_security?: Clause };
  if (!clause) return parts?.securityAt.length ? unreadable : undefined;
  if (!parts || parts.securityAt.length > 2) return unreadable;
  const { definer, security_type: type } = clause;
  const user = definer?.username?.name;
  if (clause.is_definer_current_user || (type === "DEFINER" && !definer))
    return `Name the user who runs this view, as in ${form("a")}. Without a name, ClickHouse takes the account that deploys, which can be another one in each environment.`;
  if (definer?.host_pattern !== undefined)
    return `Not supported: a user with a host. Write only the name, as in ${form("a")}.`;
  if (definer && user === undefined)
    return `Write the user as a name, not in single quotes, as in ${form("a b")}.`;
  if (user !== undefined && (parts.definer !== user || !user))
    return unreadable;
  if (user !== undefined && !parts.type)
    return `Also write SQL SECURITY, so that it is clear who runs this view: ${form(user)}.`;
  if (user !== undefined && type !== "DEFINER")
    return `The user has no effect with SQL SECURITY ${type}. Write only SQL SECURITY ${type}, or ${form(user)}.`;
  return parts.type === type && parts.runs ? undefined : unreadable;
});

/** ClickHouse would take the clause away without an error. */
export const leavesOut = (view: string, from: string) =>
  `${view} has ${from}, and this statement does not say who runs the view. ClickHouse would remove the clause without an error. Add ${from} to keep it, or ${invoker} to let everyone read with their own rights.`;

// A list for a sentence. Names from the migrations only.
const listed = (tables: Iterable<string>) => [...tables].sort().join(", ");

const userIn = (runs: string) =>
  runs.slice("DEFINER = ".length, -" SQL SECURITY DEFINER".length);

/** What a clause means for whoever reads the view. */
const meaning = (runs: string, tables: Iterable<string>) => {
  const reads = listed(tables) || "what it reads";
  if (runs === invoker)
    return `Everyone who reads the view needs their own rights on ${reads}.`;
  if (runs === "SQL SECURITY NONE")
    return `ClickHouse checks nobody's rights on ${reads}, so everyone who may read the view gets its rows.`;
  return `ClickHouse reads ${reads} with the rights of ${userIn(runs)}, who needs SELECT there, and everyone who may read the view gets its rows.`;
};

/**
 * Who runs a view after a statement, and who did before. Nothing if everyone
 * uses their own rights, before and after.
 */
export function securityNote(
  view: string,
  from: string | undefined,
  to: string,
  tables: Iterable<string>,
): SecurityNote | undefined {
  if ((from ?? invoker) === to)
    return to === invoker
      ? undefined
      : { text: `${view} keeps ${to}. ${meaning(to, tables)}`, changes: false };
  return {
    text:
      (from
        ? `Who runs ${view} changes from ${from} to ${to}. `
        : `${view} is created with ${to}. `) + meaning(to, tables),
    changes: from !== undefined,
  };
}

// A materialized view can leave this open. With REFRESH, the server then writes the
// account that creates the view. Without it, there is a case that no clause says.
const nobody = "no clause";
const deployer = "the account that deploys";
const unread = "a clause that Clickbox cannot read";
const readable = "Write the user without escapes, and a type for every column.";

// The clause as it is written, and whether Clickbox can read it. The parser also
// sees one behind an unusual column list, which only a view without REFRESH has.
const writtenClause = Effect.fn("ViewSecurity.writtenClause")(function* (
  sql: string,
) {
  const parts = yield* materializedParts(sql);
  if (parts)
    return {
      clause: parts.securityAt.length
        ? (parts.security ?? parts.unread ?? currentUser)
        : undefined,
      reads: !parts.unread,
    };
  const ast = (yield* parseSql(sql)) as {
    readonly is_materialized_view?: unknown;
    readonly sql_security?: unknown;
  };
  return {
    clause: ast.is_materialized_view && ast.sql_security ? unread : undefined,
    reads: false,
  };
});

/** Who runs a materialized view, in words. */
export const materializedRuns = Effect.fn("ViewSecurity.materializedRuns")(
  function* (sql: string) {
    const parts = yield* materializedParts(sql);
    if (!parts) return (yield* writtenClause(sql)).clause ?? nobody;
    return (
      parts.security ??
      (parts.unread
        ? unread
        : parts.refresh || parts.securityAt.length
          ? deployer
          : nobody)
    );
  },
);

/**
 * Who runs a materialized view after a statement, who did before, and whose
 * inserts or refreshes can fail. Nothing if the statement leaves it open and it
 * was open before.
 */
export const materializedNote = Effect.fn("ViewSecurity.materializedNote")(
  function* (view: string, from: string | undefined, sql: string) {
    const to = yield* materializedRuns(sql);
    // It can differ from an earlier one that Clickbox cannot read either.
    if (to === unread)
      return {
        text: `Clickbox cannot read who runs ${view}, so it did not check the user's rights. ${readable}`,
        changes: from !== undefined,
      } satisfies SecurityNote;
    const parts = yield* materializedParts(sql);
    const changes = from !== undefined && from !== to;
    if (!changes && !parts?.securityAt.length) return undefined;
    const { select } = (yield* parseSql(sql)) as { readonly select?: unknown };
    const { tables } = queryReads(select);
    const source = trigger(select) ?? "its source";
    const others = parts?.refresh
      ? [...tables]
      : storedSources(select, source, tables);
    const destination =
      parts && "destination" in parts ? parts.destination : view;
    const means =
      to === nobody
        ? others.length
          ? `Whoever inserts into ${source} then needs SELECT on ${listed(others)}. Without it, their inserts fail.`
          : `Its query reads nothing but the inserted rows, so whoever inserts into ${source} needs no other rights.`
        : to === "SQL SECURITY NONE"
          ? `ClickHouse checks nobody's rights on ${listed(tables)} and ${destination}.`
          : `ClickHouse runs it with the rights of ${to === deployer ? deployer : userIn(to)}, who needs ${
              parts?.replaces
                ? "SELECT, INSERT, CREATE TABLE and DROP TABLE on the whole database, because every refresh fills a new table. Without them, ClickHouse refuses the view."
                : `SELECT on ${listed(tables)} and INSERT on ${destination}. Without them, ${parts?.refresh ? "its refreshes" : `inserts into ${source}`} fail.`
            }`;
    const says = changes
      ? to === nobody
        ? `${view} loses ${from}.`
        : `Who runs ${view} changes from ${from} to ${to}.`
      : `${view} ${from ? "keeps" : "is created with"} ${to === deployer ? "CURRENT_USER" : to}.`;
    return { text: says + " " + means, changes } satisfies SecurityNote;
  },
);

const runsNow = (sql: string | undefined) =>
  sql === undefined
    ? Effect.succeed(undefined)
    : Effect.gen(function* () {
        const parts = yield* ordinaryParts(sql);
        if (parts) return parts.runs ?? "a clause that Clickbox cannot read";
        return (yield* materializedParts(sql))
          ? yield* materializedRuns(sql)
          : undefined;
      });

/** Who runs a view that changed on the target, if that is another user now. */
export const securityDrift = Effect.fn("ViewSecurity.drift")(function* ({
  before,
  after,
}: {
  readonly before: string | undefined;
  readonly after: string | undefined;
}) {
  const from = yield* runsNow(before);
  const to = yield* runsNow(after);
  return from !== undefined && to !== undefined && from !== to
    ? { runs: { from, to } }
    : {};
});
export const driftNote = (
  view: string,
  { from, to }: { readonly from: string; readonly to: string },
) => `Who runs ${view} changed from ${from} to ${to}.`;

/**
 * The last definition of every view, also of one that was dropped. An ordinary
 * and a materialized view can have had the same name.
 */
export const lastViews = (steps: MigrationSteps) => {
  const last = new Map<string, { name: string; sql: string }>();
  for (const { kind, target: name, sql } of steps.filter((step) =>
    creates(step, "view", "materialized view"),
  ))
    last.set((kind === "ordinaryView") + name, { name, sql });
  return [...last.values()];
};

const notStated = Effect.fn("ViewSecurity.notStated")(function* (
  step: MigrationSteps[number],
  before: string,
) {
  const was = yield* ordinaryParts(before);
  if (!was || was.runs === invoker) return undefined;
  if ((yield* ordinaryParts(step.sql))?.securityAt.length) return undefined;
  return leavesOut(
    step.target,
    was.runs ?? "a DEFINER or SQL SECURITY clause that Clickbox cannot read",
  );
});

/** The first statement that takes a clause away without saying so. */
export const lostClause = Effect.fn("ViewSecurity.lostClause")(function* (
  steps: MigrationSteps,
) {
  const last = new Map<string, string>();
  for (const step of steps) {
    if (step.kind !== "ordinaryView") continue;
    const reason = yield* notStated(step, last.get(step.target) ?? "");
    if (reason) return { path: step.path, reason };
    last.set(step.target, step.sql);
  }
  return undefined;
});

/**
 * The first view that loses its clause because schema/ does not have it. A
 * snapshot shows the user of a view with REFRESH only if a migration names one.
 */
export const checkStated = Effect.fn("ViewSecurity.checkStated")(function* (
  desired: MigrationSteps,
  before: readonly { readonly name: string; readonly sql: string }[],
) {
  for (const step of desired) {
    if (creates(step, "materialized view")) {
      const now = yield* writtenClause(step.sql);
      if (now.reads && now.clause) continue;
      for (const { name, sql } of before) {
        if (name !== step.target) continue;
        const { clause } = yield* writtenClause(sql);
        if (clause && !now.reads)
          return {
            path: step.target,
            reason: `${name} has ${clause}, and Clickbox cannot read who runs it in schema/. ${readable}`,
          };
        if (clause)
          return {
            path: step.target,
            reason: `${name} has ${clause}, and its definition in schema/ does not say who runs it. Add the clause there to keep it. To remove it on purpose, write a migration by hand that drops the view and creates it without the clause.`,
          };
      }
      continue;
    }
    if (step.kind !== "ordinaryView") continue;
    for (const { name, sql } of before) {
      if (name !== step.target) continue;
      const reason = yield* notStated(step, sql);
      if (reason) return { path: step.target, reason };
    }
  }
  return undefined;
});
