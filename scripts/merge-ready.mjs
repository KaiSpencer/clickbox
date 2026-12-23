// Reports whether a pull request into main can be merged:
//   node scripts/merge-ready.mjs <number>
// It reads GitHub and changes nothing. The review verdict is not on GitHub, so
// it prints the commit that the verdict must name.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

// What the server runs of canary.yml test.
const serverPaths = /^(packages|e2e)\/|^compatibility\.json$|^pnpm-lock\.yaml$/;

// GitHub returns at most this many checks and runs at once.
const limit = 100;

export function problems({ pull, checks, runs, range, files, mainFiles }) {
  const found = [];
  if (pull.state !== "OPEN") found.push("It is " + pull.state.toLowerCase());
  if (pull.isDraft) found.push("It is a draft");
  if (pull.baseRefName !== "main")
    found.push("It targets " + pull.baseRefName + ", not main");
  if (pull.mergeable !== "MERGEABLE")
    found.push(
      pull.mergeable === "CONFLICTING"
        ? "It conflicts with main"
        : "GitHub has not worked out yet whether it conflicts with main",
    );
  // Another workflow or a commit status can use the same name.
  const ci = checks.find((c) => c.name === "CI" && c.workflowName === "CI");
  if (!ci) found.push("The CI check has not run on this commit");
  else if (ci.conclusion === "SKIPPED" || ci.conclusion === "NEUTRAL")
    found.push("CI: " + ci.conclusion.toLowerCase());
  if (checks.length >= limit)
    found.push("GitHub lists only the first " + limit + " checks");
  for (const { name, status, conclusion } of checks)
    if (status !== "COMPLETED") found.push(name + " is still running");
    else if (!["SUCCESS", "SKIPPED", "NEUTRAL"].includes(conclusion))
      found.push(name + ": " + conclusion.toLowerCase());
  const shared = files.filter((file) => mainFiles.includes(file));
  if (shared.length)
    found.push("main has changed files it also changes: " + shared.join(", "));
  if (files.some((file) => serverPaths.test(file))) {
    if (runs.length >= limit)
      found.push("GitHub lists only the first " + limit + " server runs");
    for (const version of [range.minimum, range.testedThrough]) {
      // canary.yml puts the version in the title. The run that started last
      // counts, and a rerun has a new start.
      const run = runs
        .filter((r) => r.displayTitle === "Server compatibility " + version)
        .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))[0];
      const result = run ? run.conclusion || "still running" : "not run";
      if (result !== "success")
        found.push("ClickHouse " + version + ": " + result);
    }
  }
  return found;
}

function read(number) {
  const gh = (...args) =>
    JSON.parse(
      execFileSync("gh", args, {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      }),
    );
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
  const changed = (from, to) =>
    git("diff", "--name-only", "--no-renames", "-z", from, to)
      .split("\0")
      .filter(Boolean);
  const pull = gh(
    "pr",
    "view",
    number,
    "--json",
    "state,isDraft,baseRefName,mergeable,headRefOid,statusCheckRollup",
  );
  const head = pull.headRefOid;
  git("fetch", "--quiet", "origin", "main", "refs/pull/" + number + "/head");
  const base = git("merge-base", "origin/main", head).trim();
  const runs = gh(
    "run",
    "list",
    "--workflow",
    "canary.yml",
    "--commit",
    head,
    "--limit",
    String(limit),
    "--json",
    "displayTitle,conclusion,startedAt",
  );
  return {
    pull,
    runs,
    range: JSON.parse(git("show", head + ":compatibility.json")),
    checks: pull.statusCheckRollup.map((check) =>
      // A commit status has other fields than a check run.
      check.state
        ? { name: check.context, status: "COMPLETED", conclusion: check.state }
        : check,
    ),
    files: changed(base, head),
    mainFiles: changed(base, "origin/main"),
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const number = process.argv[2];
  if (!/^\d+$/.test(number ?? ""))
    throw Error("Usage: node scripts/merge-ready.mjs <pull request number>");
  const state = read(number);
  const found = problems(state);
  for (const problem of found) console.log("✗ " + problem);
  if (found.length) process.exitCode = 1;
  else console.log("✓ GitHub has nothing against merging #" + number);
  console.log(
    "The review must say that it is safe to merge " + state.pull.headRefOid,
  );
}
