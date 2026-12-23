import { appendFileSync } from "node:fs";
import * as Effect from "effect/Effect";
import type { githubRequest } from "@clickbox/core/platform";
import {
  benchMarker,
  combinedMarker,
  comment,
  comparison,
  ownedBy,
  type PR,
} from "../github.ts";

// The commits a run compared. A checkout of GitHub's merge commit measures that
// commit, not the head of the pull request.
type Measured = { base: string; head: string };
const short = (sha: string) => "`" + sha.slice(0, 8) + "`";
export const body = (pr: PR, message: string, measured?: Measured) =>
  benchMarker +
  ["## Clickbox Bench", "", comparison(pr, measured), "", message].join("\n");
export const publish = (
  pr: PR | undefined,
  message: string,
  skip: boolean,
  measured?: Measured,
  request?: typeof githubRequest,
) =>
  comment(
    skip ? undefined : pr,
    (comments) =>
      // `clickbox ci` reports these benchmarks already.
      ownedBy(comments, combinedMarker)
        ? undefined
        : (ownedBy(comments, benchMarker) ?? "new"),
    () => body(pr!, message, measured),
    request,
  );
export const notify = (
  pr: PR | undefined,
  message: string,
  skip: boolean,
  measured?: Measured,
) =>
  publish(pr, message, skip, measured).pipe(
    Effect.catch(() =>
      Effect.sync(() =>
        console.error(
          "Could not update Clickbox Bench comment. Check pull-requests: write.",
        ),
      ),
    ),
  );
export function jobSummary(
  pr: PR | undefined,
  message: string,
  measured?: Measured,
) {
  if (process.env.GITHUB_ACTIONS === "true" && process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      (pr
        ? body(pr, message, measured)
        : measured
          ? short(measured.base) +
            " → " +
            short(measured.head) +
            "\n\n" +
            message
          : message) + "\n",
    );
}
