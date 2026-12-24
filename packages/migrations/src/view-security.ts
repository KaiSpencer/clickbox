import * as Effect from "effect/Effect";
import { invoker, ordinaryParts, writtenUser } from "./definition.ts";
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

/** What a clause means for whoever reads the view. */
const meaning = (runs: string, tables: Iterable<string>) => {
  const reads = listed(tables) || "what it reads";
  if (runs === invoker)
    return `Everyone who reads the view needs their own rights on ${reads}.`;
  if (runs === "SQL SECURITY NONE")
    return `ClickHouse checks nobody's rights on ${reads}, so everyone who may read the view gets its rows.`;
  const user = runs.slice("DEFINER = ".length, -" SQL SECURITY DEFINER".length);
  return `ClickHouse reads ${reads} with the rights of ${user}, who needs SELECT there, and everyone who may read the view gets its rows.`;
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
) {
  if ((from ?? invoker) === to)
    return to === invoker
      ? undefined
      : `${view} ${from ? "keeps" : "has"} ${to}. ${meaning(to, tables)}`;
  return (
    (from
      ? `Who runs ${view} changes from ${from} to ${to}. `
      : `${view} is created with ${to}. `) + meaning(to, tables)
  );
}

const runsNow = (sql: string | undefined) =>
  sql === undefined
    ? Effect.succeed(undefined)
    : Effect.map(ordinaryParts(sql), (parts) =>
        parts
          ? (parts.runs ?? "a clause that Clickbox cannot read")
          : undefined,
      );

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

/** The last definition of every ordinary view, also of one that was dropped. */
export const lastViews = Effect.fn("ViewSecurity.lastViews")(function* (
  steps: MigrationSteps,
) {
  const last = new Map<string, string>();
  for (const step of steps)
    if (step.kind === "ordinaryView") last.set(step.target, step.sql);
  return [...last].map(([name, sql]) => ({ name, sql }));
});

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

/** The first view that loses its clause because schema/ does not have it. */
export const checkStated = Effect.fn("ViewSecurity.checkStated")(function* (
  desired: MigrationSteps,
  before: readonly { readonly name: string; readonly sql: string }[],
) {
  for (const step of desired) {
    if (step.kind !== "ordinaryView") continue;
    for (const { name, sql } of before) {
      if (name !== step.target) continue;
      const reason = yield* notStated(step, sql);
      if (reason) return { path: step.target, reason };
    }
  }
  return undefined;
});
