import { Database } from "@clickbox/core";
import { parseSql } from "@clickbox/core/parser";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { granted } from "./attempt.ts";
import { fault } from "./changes.ts";
import {
  currentUser,
  invoker,
  materializedParts,
  ordinaryParts,
  withSecurity,
  writtenUser,
} from "./definition.ts";
import { creates } from "./objects.ts";
import type { Snapshot } from "./catalog.ts";
import type { MigrationSteps } from "./source.ts";

const setting = Schema.is(
  Schema.Tuple([Schema.Struct({ value: Schema.String })]),
);
const unchecked = (name: string, message: string) =>
  Console.error(
    `Clickbox: ${name}: ${message} ClickHouse checks it when it creates the view.`,
  );
// The parser also reads a name with escapes.
const namedIn = (ast: unknown) =>
  (
    ast as {
      readonly sql_security?: {
        readonly definer?: { readonly username?: { readonly name?: string } };
      };
    }
  ).sql_security?.definer?.username?.name;
const clausesOf = (steps: MigrationSteps) =>
  Effect.map(
    Effect.forEach(
      steps.filter((step) => creates(step, "view", "materialized view")),
      (step) =>
        Effect.gen(function* () {
          if (step.kind === "ordinaryView") {
            const parts = yield* ordinaryParts(step.sql);
            const { runs, definer: user } = parts ?? {};
            return { step, ordinary: true, parts, runs, user };
          }
          const parts = yield* materializedParts(step.sql);
          const user = namedIn(yield* parseSql(step.sql));
          return { step, ordinary: false, parts, runs: parts?.security, user };
        }),
    ),
    (all) =>
      all.flatMap(({ step, ordinary, parts, runs, user }) =>
        ordinary && !runs
          ? []
          : [
              {
                step,
                runs,
                // Whether a server can add a clause that the statement lacks. It
                // always does that for a view with REFRESH, which is documented.
                open:
                  parts?.securityAt.length === 0 &&
                  (ordinary || !("refresh" in parts && parts.refresh)),
                ordinary,
                user: runs === "SQL SECURITY NONE" ? undefined : user,
              },
            ],
      ),
  );

const isMyself = (user: string) =>
  Effect.flatMap(Database, (db) =>
    Effect.map(
      db.rows("SELECT currentUser() = {user:String} AS result", { user }),
      granted,
    ),
  );

/** A materialized view with the clause that another definition of it has. */
export const withClauseOf = Effect.fn("ViewSecurity.withClauseOf")(function* (
  view: Snapshot[number],
  other: Snapshot[number],
) {
  const parts = yield* materializedParts(other.sql);
  return parts
    ? {
        ...view,
        sql: yield* withSecurity(
          view.sql,
          parts.security ??
            parts.unread ??
            (parts.securityAt.length ? currentUser : ""),
        ),
      }
    : view;
});

/**
 * If schema/ leaves the user of a materialized view to the account that deploys,
 * any user matches it. `before` still shows one that the migrations do not leave
 * open. Put that back, so that push changes it, unless this account has pushed
 * the view already.
 */
export const keepNamed = Effect.fn("ViewSecurity.keepNamed")(function* (
  before: Snapshot,
  actual: Snapshot,
) {
  return yield* Effect.forEach(actual, (view) =>
    Effect.gen(function* () {
      const former = before.find(({ name }) => name === view.name);
      const parts = former && (yield* materializedParts(former.sql));
      const named = parts?.definer !== undefined || !!parts?.unread;
      if (!former || !named) return view;
      const now = yield* materializedParts(view.sql);
      if (!now || now.security || now.unread) return view;
      if (parts.definer !== undefined && (yield* isMyself(parts.definer)))
        return view;
      return yield* withClauseOf(view, former);
    }),
  );
});

/** Whether the users who have to run these views exist. */
export const checkDefiners = Effect.fn("ViewSecurity.checkDefiners")(function* (
  steps: MigrationSteps,
) {
  const db = yield* Database;
  const seen = new Set<string>();
  for (const { step, user } of yield* clausesOf(steps)) {
    if (user === undefined || seen.has(user)) continue;
    seen.add(user);
    const found = yield* db
      .rows("SELECT name FROM system.users WHERE name = {user:String}", {
        user,
      })
      .pipe(Effect.option);
    if (found._tag === "None")
      yield* unchecked(
        step.target,
        `Cannot see whether the user ${writtenUser(user)} exists. Grant SELECT(name) ON system.users to check that before the first statement.`,
      );
    else if (!found.value.length)
      return yield* fault(
        step.path,
        `The user ${writtenUser(user)}, who has to run ${step.target}, does not exist on this target, or a row policy hides it. Every environment needs this user, so create it first.`,
      );
  }
});

/**
 * Whether this account can create these views with their clauses. Call
 * it before the first statement, so that a known problem does not leave half of a
 * migration behind. A plan can come from another account.
 */
export const checkDeployer = Effect.fn("ViewSecurity.checkDeployer")(function* (
  steps: MigrationSteps,
) {
  const db = yield* Database;
  const views = yield* clausesOf(steps);
  // The server setting that lets ClickHouse create views without a clause.
  const ignored = db
    .rows(
      "SELECT value FROM system.server_settings WHERE name = 'ignore_empty_sql_security_in_create_view_query'",
    )
    .pipe(
      Effect.map((rows) => (setting(rows) ? rows[0].value : undefined)),
      Effect.orElseSucceed(() => undefined),
    );
  const fed = views.find(({ open, ordinary }) => open && !ordinary);
  if (fed && /^(0|false)$/.test((yield* ignored) ?? ""))
    return yield* fault(
      fed.step.path,
      `${fed.step.target} does not say who runs it. On this server, ignore_empty_sql_security_in_create_view_query is off, so ClickHouse would add a clause, and the view would differ from this migration. Write DEFINER = a SQL SECURITY DEFINER with the user who should run it, or SQL SECURITY NONE.`,
    );
  const silent = views.find(({ open, ordinary }) => open && ordinary);
  if (silent) {
    const rows = yield* db.rows(
      "SELECT value FROM system.settings WHERE name = 'default_normal_view_sql_security'",
    );
    if (setting(rows) && rows[0].value !== "INVOKER") {
      if (!/^(1|true)$/.test((yield* ignored) ?? ""))
        return yield* fault(
          silent.step.path,
          `${silent.step.target} does not say who runs it, and this account has default_normal_view_sql_security = ${rows[0].value}, which ClickHouse could use for it. Write ${invoker} in the statement, or the clause that you want.`,
        );
    }
  }
  const seen = new Set<string>();
  for (const { step, runs, user } of views) {
    if (!runs || runs === invoker || seen.has(runs)) continue;
    seen.add(runs);
    // Nobody needs a grant to name themselves.
    if (user !== undefined && (yield* isMyself(user))) continue;
    const grant =
      user === undefined
        ? "ALLOW SQL SECURITY NONE ON *.*"
        : "SET DEFINER ON " + writtenUser(user);
    // A read-only query would always deny the grant for NONE.
    const allowed = yield* (db.granted?.(grant) ?? Effect.succeed(true)).pipe(
      Effect.option,
    );
    if (allowed._tag === "None")
      yield* unchecked(step.target, `Cannot check the grant ${grant}.`);
    else if (!allowed.value)
      return yield* fault(
        step.path,
        `This account cannot create ${step.target} with ${runs}. Missing grant ${grant}.`,
      );
  }
});
