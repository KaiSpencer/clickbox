import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

export const execGit = (
  root: string,
  args: string[],
  options: { input?: string; env?: Record<string, string> } = {},
) =>
  execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    input: options.input,
    env: { ...process.env, ...options.env },
    stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });

/** A file of a commit, which does not have to be text. */
export const gitFile = (root: string, commit: string, path: string) =>
  execFileSync("git", ["show", commit + ":" + path], {
    cwd: root,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });

export const revision = (root: string, name: string) =>
  execGit(root, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    name + "^{commit}",
  ]).trim();

// Preserve the caller's path spelling (e.g. /var vs /private/var on macOS).
export const repository = (root: string) =>
  resolve(root, execGit(root, ["rev-parse", "--show-cdup"]).trim());

type PullRequest = { base: { sha: string }; head: { sha: string } };

// GitHub's merge ref joins the base branch and the pull request. Its first
// parent is the base it contains, which can be newer than the event's.
export function mergedBase(root: string, pr: PullRequest, ref = "HEAD") {
  const [, ...parents] = execGit(root, [
    "rev-list",
    "--parents",
    "-n1",
    revision(root, ref),
  ])
    .trim()
    .split(" ");
  return parents.length === 2 && parents[1] === pr.head.sha
    ? parents[0]!
    : undefined;
}

/** The commit where `ref` branched off from `tip`. */
export function mergeBase(
  root: string,
  tip: string,
  ref: string,
  // What to do instead, for a command that can compare with something else.
  advice = "",
) {
  const head = revision(root, ref);
  const full =
    " Check out the full history, for example with fetch-depth: 0" +
    (advice ? ", or " + advice : "") +
    ".";
  // Missing history can hide the right commit behind an older one.
  if (
    execGit(root, ["rev-parse", "--is-shallow-repository"]).trim() !== "false"
  )
    throw Error(
      "Cannot find where this branch started in a shallow clone." + full,
    );
  let base;
  try {
    base = revision(root, tip);
  } catch (cause) {
    throw Error("The base commit " + tip + " is not in this clone." + full, {
      cause,
    });
  }
  try {
    return execGit(root, ["merge-base", base, head]).trim();
  } catch (cause) {
    // Git exits 1 without a message when there is no common commit.
    if ((cause as { status?: number }).status !== 1) throw cause;
    throw Error(
      "This branch shares no history with its base." +
        (advice ? " To choose what to compare with, " + advice + "." : ""),
      { cause },
    );
  }
}

/**
 * The commit a pull request changes. The tip of its base branch can hold work
 * that the pull request does not have, which would look like the opposite change.
 */
export const pullRequestBase = (
  root: string,
  pr: PullRequest,
  ref = "HEAD",
  advice = "",
) => mergedBase(root, pr, ref) ?? mergeBase(root, pr.base.sha, ref, advice);
