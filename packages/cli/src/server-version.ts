import { Database } from "@clickbox/core";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import range from "../../../compatibility.json" with { type: "json" };

import { series } from "../../../scripts/server-series.ts";
export function warning(version: string) {
  const value = series(version);
  if (value === undefined)
    return "Could not identify the ClickHouse server release. Continuing without a compatibility check.";
  if (value >= series(range.minimum)! && value <= series(range.testedThrough)!)
    return;
  return (
    "ClickHouse " +
    version.split(/[+\s-]/)[0] +
    " is outside the tested range " +
    range.minimum +
    "–" +
    range.testedThrough +
    ". Continuing."
  );
}

// Advisory only. Never turn a failed probe into a failed migration or print
// server errors (which can include connection details) on the warning path.
export const checkServer = Effect.gen(function* () {
  const db = yield* Database;
  const [row] = yield* db.rows("SELECT version() AS version");
  return warning(
    String((row as { version?: unknown } | undefined)?.version ?? ""),
  );
}).pipe(
  Effect.provide(Database.connection(true)),
  Effect.timeout("3 seconds"),
  Effect.catch(() => Effect.succeed(warning(""))),
  Effect.flatMap((message) =>
    message ? Console.error("Clickbox: " + message) : Effect.void,
  ),
);
