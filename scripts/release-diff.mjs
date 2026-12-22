// Compare the checked-out merge result to its base, never a PR title or branch.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

// Each group has its own version. A release bumps one group or both.
const groups = {
  npm: ["packages/clickbox", "packages/cli"],
  extension: ["editors/vscode"],
};
const files = (dirs) =>
  dirs.flatMap((dir) => [dir + "/package.json", dir + "/CHANGELOG.md"]);
const versioned = Object.values(groups).flatMap(files);
const note = /^\.changeset\/(?!README\.md$)[\w-]+\.md$/;
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

// The kind of change, and which groups a version change releases.
export function classify(base, cwd = process.cwd()) {
  const full = { kind: "full", npm: false, extension: false };
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const diff = git(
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
  for (let i = 0; i < diff.length - 1; i += 2) {
    const [oldMode, newMode, , , status] = diff[i].slice(1).split(" ");
    const path = diff[i + 1];
    if (
      !["100644", "000000"].includes(oldMode) ||
      !["100644", "000000"].includes(newMode)
    )
      return full;
    if (note.test(path)) notes.push(status);
    else if (status === "M" && versioned.includes(path)) changed.add(path);
    else return full;
  }
  if (!notes.length) return full;
  if (!changed.size && notes.every((s) => s === "A" || s === "M"))
    return { ...full, kind: "notes" };
  if (!changed.size || notes.some((s) => s !== "D")) return full;
  const released = {};
  for (const [group, dirs] of Object.entries(groups)) {
    const paths = files(dirs);
    released[group] = paths.some((path) => changed.has(path));
    if (!released[group]) continue;
    if (!paths.every((path) => changed.has(path)) || !raised(dirs)) return full;
  }
  return { kind: "version", ...released };

  // Whether the only edit is one higher version, shared by the whole group.
  function raised(dirs) {
    const versions = dirs.map((dir) => next(dir + "/package.json"));
    return versions[0] && versions.every((v) => v === versions[0]);
  }
  function next(path) {
    const before = git("show", base + ":" + path);
    const after = git("show", "HEAD:" + path);
    const from = JSON.parse(before).version;
    const to = JSON.parse(after).version;
    if (!stable.test(from) || !stable.test(to)) return;
    const parts = from.split(".").map(Number);
    const delta = to
      .split(".")
      .map((n, i) => Number(n) - parts[i])
      .find((n) => n !== 0);
    const edited = before.replace(
      '"version": "' + from + '"',
      '"version": "' + to + '"',
    );
    if (delta > 0 && edited === after) return to;
  }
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
  // The workspace install provides the parser package and licenses.
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  // The CI job itself.
  ".github/workflows/ci.yml",
  "scripts/release-diff.mjs",
];

// What the packaged extension and its smoke test depend on, besides the CLI
// features that the other jobs already cover.
const extensionPaths = [
  "editors/",
  "packages/lsp/",
  "package.json",
  "pnpm-lock.yaml",
  "scripts/extension.ts",
  "scripts/packages.ts",
  "scripts/release-diff.mjs",
  ".github/workflows/ci.yml",
  ".github/workflows/release.yml",
];

function changedFiles(base, cwd) {
  return execFileSync(
    "git",
    ["diff", "--name-only", "--no-renames", "-z", base, "HEAD", "--"],
    { cwd, encoding: "utf8" },
  ).split("\0");
}
const matches = (paths, file) =>
  paths.some((path) =>
    path.endsWith("/") ? file.startsWith(path) : file === path,
  );

export function touchesSite(base, cwd = process.cwd()) {
  // The site reads top-level guides, excluding contributor notes.
  return changedFiles(base, cwd).some(
    (file) => /^docs\/[^/]+\.md$/.test(file) || matches(sitePaths, file),
  );
}

export function touchesExtension(base, cwd = process.cwd()) {
  return changedFiles(base, cwd).some((file) => matches(extensionPaths, file));
}

if (import.meta.main) {
  const base = process.argv[2];
  const { kind, npm, extension } = classify(base);
  const outputs = {
    kind,
    npm,
    extension,
    site: touchesSite(base),
    editor: touchesExtension(base),
  };
  console.log(outputs);
  for (const [name, value] of Object.entries(outputs))
    appendFileSync(process.env.GITHUB_OUTPUT, name + "=" + value + "\n");
}
