import { appendFileSync, readFileSync } from "node:fs";
import * as Effect from "effect/Effect";
import { githubRequest } from "@clickbox/core/platform";

type PR = {
  number: number;
  base: { sha: string; ref: string };
  head: { sha: string; repo: { full_name: string } | null };
};
export function pullRequest(): PR | undefined {
  const env = process.env;
  if (
    env.GITHUB_ACTIONS !== "true" ||
    env.GITHUB_EVENT_NAME !== "pull_request" ||
    !env.GITHUB_EVENT_PATH
  )
    return;
  return JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")).pull_request;
}
const marker = "<!-- clickbox:bench -->";
type Comment = { id: number; body: string; user: { login: string } };
export function owned(comments: Comment[]) {
  return comments.find(
    (c) =>
      c.user?.login === "github-actions[bot]" &&
      c.body?.startsWith(marker + "\n"),
  );
}
// The commits a run compared. A checkout of GitHub's merge commit measures that
// commit, not the head of the pull request.
type Measured = { base: string; head: string };
const short = (sha: string) => "`" + sha.slice(0, 8) + "`";
export function body(pr: PR, message: string, measured?: Measured) {
  const env = process.env;
  const link =
    "https://github.com/" +
    env.GITHUB_REPOSITORY +
    "/actions/runs/" +
    env.GITHUB_RUN_ID;
  const branch = pr.base.ref.replace(/[^a-zA-Z0-9_./-]/g, "");
  return [
    marker,
    "## Clickbox Bench",
    "",
    "`" +
      branch +
      (measured ? "@" + measured.base.slice(0, 8) : "") +
      "` → " +
      short(pr.head.sha) +
      (measured && measured.head !== pr.head.sha
        ? " (measured at " + short(measured.head) + ")"
        : "") +
      " · [Workflow & artifacts](" +
      link +
      ")",
    "",
    message,
  ].join("\n");
}
export const publish = Effect.fn("Bench.publish")(function* (
  pr: PR | undefined,
  message: string,
  skip: boolean,
  measured?: Measured,
  request: typeof githubRequest = githubRequest,
) {
  if (
    !pr ||
    skip ||
    !process.env.GITHUB_TOKEN ||
    pr.head.repo?.full_name !== process.env.GITHUB_REPOSITORY ||
    process.env.GITHUB_ACTOR === "dependabot[bot]"
  )
    return;
  const issue = "/issues/" + pr.number + "/comments";
  let existing: Comment | undefined;
  for (let page = 1; ; page++) {
    const comments = yield* request(
      issue + "?per_page=100&page=" + page,
    ) as Effect.Effect<Comment[], unknown>;
    existing = owned(comments);
    if (existing || comments.length < 100) break;
  }
  // Recheck after pagination. A newer push may have landed mid-benchmark.
  const current = yield* request("/pulls/" + pr.number) as Effect.Effect<
    PR,
    unknown
  >;
  if (current.head.sha !== pr.head.sha) return;
  yield* request(
    existing ? "/issues/comments/" + existing.id : issue,
    existing ? "PATCH" : "POST",
    body(pr, message, measured),
  );
});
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
