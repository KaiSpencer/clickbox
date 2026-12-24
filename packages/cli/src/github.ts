import { readFileSync } from "node:fs";
import * as Effect from "effect/Effect";
import { githubRequest } from "@clickbox/core/platform";

export type PR = {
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

export type Comment = { id: number; body: string; user: { login: string } };
export const ownedBy = (comments: Comment[], marker: string) =>
  comments.find(
    (c) =>
      c.user?.login === "github-actions[bot]" && c.body?.startsWith(marker),
  );
// How comments of `clickbox ci` start. One with benchmarks replaces the comment
// of `clickbox bench`.
export const reportMarker = "<!-- clickbox:ci";
export const combinedMarker = reportMarker + " bench -->\n";
export const benchMarker = "<!-- clickbox:bench -->\n";

export const short = (sha: string) => "`" + sha.slice(0, 8) + "`";
/** What a comment is about. A merge commit is not the head of the PR. */
export function comparison(
  pr: PR,
  measured?: { base: string; head: string },
  verb = "measured",
) {
  const env = process.env;
  const branch = pr.base.ref.replace(/[^a-zA-Z0-9_./-]/g, "");
  return (
    "`" +
    branch +
    (measured ? "@" + measured.base.slice(0, 8) : "") +
    "` → " +
    short(pr.head.sha) +
    (measured && measured.head !== pr.head.sha
      ? " (" + verb + " at " + short(measured.head) + ")"
      : "") +
    " · [Workflow & artifacts](" +
    (env.GITHUB_SERVER_URL ?? "https://github.com") +
    "/" +
    env.GITHUB_REPOSITORY +
    "/actions/runs/" +
    env.GITHUB_RUN_ID +
    ")"
  );
}

/** Creates or updates a comment, unless this run may not or is out of date. */
export const comment = Effect.fn("GitHub.comment")(function* (
  pr: PR | undefined,
  // The comment to update, a new one, or none.
  choose: (comments: Comment[]) => Comment | "new" | undefined,
  body: (existing?: Comment) => string,
  request: typeof githubRequest = githubRequest,
) {
  if (
    !pr ||
    !process.env.GITHUB_TOKEN ||
    pr.head.repo?.full_name !== process.env.GITHUB_REPOSITORY ||
    process.env.GITHUB_ACTOR === "dependabot[bot]"
  )
    return;
  const issue = "/issues/" + pr.number + "/comments";
  const comments: Comment[] = [];
  for (let page = 1; ; page++) {
    const found = (yield* request(
      issue + "?per_page=100&page=" + page,
    )) as Comment[];
    comments.push(...found);
    if (found.length < 100) break;
  }
  const chosen = choose(comments);
  if (!chosen) return;
  // Recheck after pagination. A newer push may have landed in the meantime.
  const current = (yield* request("/pulls/" + pr.number)) as PR;
  if (current.head.sha !== pr.head.sha) return;
  if (chosen === "new") yield* request(issue, "POST", body());
  else yield* request("/issues/comments/" + chosen.id, "PATCH", body(chosen));
});
