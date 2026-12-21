// Compare the checked-out merge result to its base, never a PR title or branch.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const packages = ["packages/clickbox", "packages/cli"];
const manifests = packages.map((dir) => dir + "/package.json");
const logs = packages.map((dir) => dir + "/CHANGELOG.md");
const note = /^\.changeset\/(?!README\.md$)[\w-]+\.md$/;
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function classify(base, cwd = process.cwd()) {
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const files = git(
    "diff",
    "--raw",
    "--no-renames",
    "-z",
    base,
    "HEAD",
    "--",
  ).split("\0");
  const notes = [];
  const changed = new Set();
  for (let i = 0; i < files.length - 1; i += 2) {
    const [oldMode, newMode, , , status] = files[i].slice(1).split(" ");
    const path = files[i + 1];
    if (
      !["100644", "000000"].includes(oldMode) ||
      !["100644", "000000"].includes(newMode)
    )
      return "full";
    if (note.test(path)) notes.push(status);
    else if (
      status === "M" &&
      (manifests.includes(path) || logs.includes(path))
    )
      changed.add(path);
    else return "full";
  }
  if (!notes.length) return "full";
  if (!changed.size && notes.every((s) => s === "A" || s === "M"))
    return "notes";
  if (
    changed.size !== manifests.length + logs.length ||
    notes.some((s) => s !== "D")
  )
    return "full";
  let version;
  for (const path of manifests) {
    const before = git("show", base + ":" + path);
    const after = git("show", "HEAD:" + path);
    const old = JSON.parse(before).version;
    const next = JSON.parse(after).version;
    if (
      !stable.test(old) ||
      !stable.test(next) ||
      (version && version !== next)
    )
      return "full";
    const parts = old.split(".").map(Number);
    const delta = next
      .split(".")
      .map((n, i) => Number(n) - parts[i])
      .find((n) => n !== 0);
    if (
      !(delta > 0) ||
      before.replace(
        '"version": "' + old + '"',
        '"version": "' + next + '"',
      ) !== after
    )
      return "full";
    version = next;
  }
  return "version";
}

// What the docs site build and its tests read. A trailing slash matches a directory.
const sitePaths = [
  "site/",
  // engine.js, impact.js and the worker bundle package sources. The tests
  // run packages/cli/dist, which scripts/build-tools.mjs builds.
  "packages/",
  "scripts/build-tools.mjs",
  // SQL fixtures, migrations and compatibility cases. Inference and the SQL
  // language server use e2e/tsconfig.json, which extends the root one.
  "e2e/",
  "tsconfig.json",
  // guides.mjs builds the docs pages from these guides.
  "docs/getting-started.md",
  "docs/editor.md",
  "docs/types.md",
  "docs/testing.md",
  "docs/migrations.md",
  "docs/backfills.md",
  // The workspace install provides the parser package and licenses.
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  // The CI job itself.
  ".github/workflows/ci.yml",
  "scripts/release-diff.mjs",
];

export function touchesSite(base, cwd = process.cwd()) {
  const files = execFileSync(
    "git",
    ["diff", "--name-only", "--no-renames", "-z", base, "HEAD", "--"],
    { cwd, encoding: "utf8" },
  ).split("\0");
  return files.some((file) =>
    sitePaths.some((path) =>
      path.endsWith("/") ? file.startsWith(path) : file === path,
    ),
  );
}

if (import.meta.main) {
  const kind = classify(process.argv[2]);
  console.log("Change type", kind);
  appendFileSync(process.env.GITHUB_OUTPUT, "kind=" + kind + "\n");
  const site = touchesSite(process.argv[2]);
  console.log("Site affected", site);
  appendFileSync(process.env.GITHUB_OUTPUT, "site=" + site + "\n");
}
