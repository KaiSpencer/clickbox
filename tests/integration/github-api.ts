import { createServer } from "node:http";
import { once } from "node:events";
import { Effect } from "effect";

type Comment = { id: number; user: { login: string }; body: string };
const bot = "github-actions[bot]";

/** The parts of the GitHub API that comments need, for one pull request. */
export const githubApi = Effect.fn(function* (head: string) {
  const state = {
    head,
    status: 200,
    comments: [] as Comment[],
    writes: [] as string[],
  };
  const add = (body: string, login = bot) =>
    state.comments.push({
      id: state.comments.length + 1,
      user: { login },
      body,
    });
  const http = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => (text += chunk));
    request.on("end", () => {
      const { method, url = "" } = request;
      const path = url.replace("/repos/owner/repo", "").replace(/\?.*/, "");
      let result: unknown = {};
      if (method !== "GET") {
        const { body } = JSON.parse(text) as { body: string };
        state.writes.push(body);
        const comment = state.comments.find(
          (c) => path === "/issues/comments/" + c.id,
        );
        if (method === "PATCH" && comment) comment.body = body;
        else if (method === "POST" && path === "/issues/7/comments") add(body);
        else throw Error("Unexpected " + method + " " + path);
      } else if (path === "/issues/7/comments") {
        const page = Number(new URL(url, "http://x").searchParams.get("page"));
        result = state.comments.slice((page - 1) * 100, page * 100);
      }
      if (path === "/pulls/7") result = { head: { sha: state.head } };
      response.statusCode = state.status;
      response.end(JSON.stringify(result));
    });
  });
  yield* Effect.addFinalizer(() =>
    Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          http.close(() => resolve());
          http.closeAllConnections();
        }),
    ),
  );
  http.listen(0, "127.0.0.1");
  yield* Effect.tryPromise(() => once(http, "listening"));
  const address = http.address();
  if (!address || typeof address === "string")
    throw Error("Expected TCP address");
  return { state, add, url: "http://127.0.0.1:" + address.port };
});

/** The environment of a `pull_request` workflow. */
export const workflowEnv = (url: string, event: string) => ({
  GITHUB_ACTIONS: "true",
  GITHUB_ACTOR: "someone",
  GITHUB_API_URL: url,
  GITHUB_EVENT_NAME: "pull_request",
  GITHUB_EVENT_PATH: event,
  GITHUB_REPOSITORY: "owner/repo",
  GITHUB_RUN_ID: "99",
  GITHUB_SERVER_URL: "https://github.com",
  GITHUB_STEP_SUMMARY: "",
  GITHUB_TOKEN: "token",
});
export const pullRequestEvent = (
  base: string,
  head: string,
  repo = "owner/repo",
) =>
  JSON.stringify({
    pull_request: {
      number: 7,
      base: { ref: "main", sha: base },
      head: { sha: head, repo: { full_name: repo } },
    },
  });
