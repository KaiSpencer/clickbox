import type { githubRequest } from "@clickbox/core/platform";
import * as Effect from "effect/Effect";
import {
  benchMarker,
  combinedMarker,
  comment,
  comparison,
  ownedBy,
  reportMarker,
  type PR,
} from "../github.ts";

// GitHub accepts 65,536 characters.
const limit = 60_000;
function fit(text: string) {
  if (text.length <= limit) return text;
  const kept = text.slice(0, text.lastIndexOf("\n", limit));
  const tags = (tag: string) => kept.split(tag).length;
  return (
    kept +
    (tags("<details>") > tags("</details>") ? "\n\n</details>" : "") +
    "\n\nThe rest is in the job summary."
  );
}

export type Message = {
  text: string;
  /** Whether to write a first comment, or only keep one up to date. */
  create: boolean;
  /** Whether it covers benchmarks. Unknown when the run stopped early. */
  benchmarks?: boolean;
  measured?: { base: string; head: string };
};
// What is left of a benchmark comment next to one that has the benchmarks.
const moved =
  benchMarker +
  "The benchmarks are now part of the Clickbox report on this pull request.";

export const publish = Effect.fn("CI.publish")(
  function* (
    pr: PR | undefined,
    { text, create, benchmarks, measured }: Message,
    request?: typeof githubRequest,
  ) {
    yield* comment(
      pr,
      (comments) =>
        ownedBy(comments, reportMarker) ??
        (benchmarks ? ownedBy(comments, benchMarker) : undefined) ??
        (create ? "new" : undefined),
      (existing) =>
        ((benchmarks ?? existing?.body.startsWith(combinedMarker))
          ? combinedMarker
          : reportMarker + " -->\n") +
        fit(text) +
        "\n\n" +
        comparison(pr!, measured, "checked"),
      request,
    );
    // Both exist when the benchmarks had a workflow of their own.
    if (benchmarks)
      yield* comment(
        pr,
        (comments) => {
          const old = ownedBy(comments, benchMarker);
          return ownedBy(comments, combinedMarker) && old?.body !== moved
            ? old
            : undefined;
        },
        () => moved,
        request,
      );
  },
  Effect.catch(() =>
    Effect.sync(() =>
      console.error(
        "Could not update the pull request comment. Check pull-requests: write.",
      ),
    ),
  ),
);
