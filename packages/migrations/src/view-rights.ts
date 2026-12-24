import { Database } from "@clickbox/core";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { granted } from "./attempt.ts";
import { fault } from "./changes.ts";
import { invoker, ordinaryParts, writtenUser } from "./definition.ts";
import type { MigrationSteps } from "./source.ts";

const setting = Schema.is(
  Schema.Tuple([Schema.Struct({ value: Schema.String })]),
);
const unchecked = (name: string, message: string) =>
  Console.error(
    `Clickbox: ${name}: ${message} ClickHouse checks it when it creates the view.`,
  );
const clausesOf = (steps: MigrationSteps) =>
  Effect.map(
    Effect.forEach(
      steps.filter((step) => step.kind === "ordinaryView"),
      (step) =>
        Effect.map(ordinaryParts(step.sql), (parts) => ({ step, parts })),
    ),
    (all) =>
      all.flatMap(({ step, parts }) =>
        parts?.runs === undefined
          ? []
          : [
              {
                step,
                runs: parts.runs,
                written: parts.securityAt.length > 0,
                user:
                  parts.runs === "SQL SECURITY NONE"
                    ? undefined
                    : parts.definer,
              },
            ],
      ),
  );

/** Whether the users who have to run these ordinary views exist. */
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
 * Whether this account can create these ordinary views with their clauses. Call
 * it before the first statement, so that a known problem does not leave half of a
 * migration behind. A plan can come from another account.
 */
export const checkDeployer = Effect.fn("ViewSecurity.checkDeployer")(function* (
  steps: MigrationSteps,
) {
  const db = yield* Database;
  const views = yield* clausesOf(steps);
  const silent = views.find(({ written }) => !written);
  if (silent) {
    const rows = yield* db.rows(
      "SELECT value FROM system.settings WHERE name = 'default_normal_view_sql_security'",
    );
    if (setting(rows) && rows[0].value !== "INVOKER") {
      const ignored = yield* db
        .rows(
          "SELECT value FROM system.server_settings WHERE name = 'ignore_empty_sql_security_in_create_view_query'",
        )
        .pipe(Effect.orElseSucceed(() => []));
      if (!setting(ignored) || !/^(1|true)$/.test(ignored[0].value))
        return yield* fault(
          silent.step.path,
          `${silent.step.target} does not say who runs it, and this account has default_normal_view_sql_security = ${rows[0].value}, which ClickHouse could use for it. Write ${invoker} in the statement, or the clause that you want.`,
        );
    }
  }
  const seen = new Set<string>();
  for (const { step, runs, user } of views) {
    if (runs === invoker || seen.has(runs)) continue;
    seen.add(runs);
    // Nobody needs a grant to name themselves.
    if (
      user !== undefined &&
      granted(
        yield* db.rows("SELECT currentUser() = {user:String} AS result", {
          user,
        }),
      )
    )
      continue;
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
