import { importConfig } from "@clickbox/core/platform";
import * as Effect from "effect/Effect";
import { execFileSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { basename, dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export type Trial = {
  name: string;
  file: string;
  ordered?: boolean;
  results?: "equal" | "ignore" | "report";
  params: Record<string, unknown>;
};
type Fixture = {
  table: string;
  source: string;
  rows: number;
  format?: "CSV" | "JSONEachRow" | "Parquet";
};
function fixtureFile(table: string, file: string, rows: number): Fixture {
  const formats = new Map([
    ["csv", "CSV"],
    ["jsonl", "JSONEachRow"],
    ["ndjson", "JSONEachRow"],
    ["parquet", "Parquet"],
  ] as const);
  const format = Array.from(formats).find(([ext]) =>
    file.endsWith("." + ext),
  )?.[1];
  return {
    table,
    rows,
    format,
    source: format ? file : readFileSync(file, "utf8"),
  };
}
export type Workload = { tests: Trial[]; fixtures: Fixture[] };
export const workload = Effect.fn("Bench.workload")(function* (
  directory: string,
  filter?: string,
  fixture?: string,
  params?: string,
) {
  if (fixture || params) {
    if (!filter) throw Error("Provide a query.sql for --fixture or --params");
    const table = basename(fixture ?? "", ".sql");
    if (fixture && !/^[a-zA-Z_]\w*$/.test(table))
      throw Error("Expected table.sql");
    const parsed: Record<string, unknown> = JSON.parse(params ?? "{}");
    if (!parsed || Array.isArray(parsed) || typeof parsed !== "object")
      throw Error("Expected a JSON parameters object");
    return {
      tests: [{ file: filter, name: basename(filter), params: parsed }],
      fixtures: fixture
        ? [{ table, source: readFileSync(fixture, "utf8"), rows: 100000 }]
        : [],
    };
  }
  const tests: Trial[] = [],
    fixtures: Fixture[] = [];
  // Keep a path instead of compiling only the working tree's SQL. Both
  // revisions must resolve the same import against their own Git tree.
  const hook = registerHooks({
    load(url, ctx, next) {
      if (!url.startsWith("file:") || !url.endsWith(".sql"))
        return next(url, ctx);
      return {
        shortCircuit: true,
        format: "module",
        source: "export default " + JSON.stringify(fileURLToPath(url)),
      };
    },
  });
  try {
    for (const file of Array.from(
      globSync("**/*.bench.ts", { cwd: directory }),
    ).sort()) {
      const path = resolve(directory, file);
      const entries: unknown = yield* importConfig(path);
      if (!Array.isArray(entries))
        throw Error("Export an array of benchmarks from " + file);
      for (const entry of entries) {
        if (
          typeof entry?.query === "string" &&
          entry.name &&
          typeof entry.name === "string" &&
          entry.params &&
          typeof entry.params === "object"
        ) {
          if (
            (entry.results !== undefined &&
              !["equal", "ignore", "report"].includes(entry.results)) ||
            (entry.ordered !== undefined && typeof entry.ordered !== "boolean")
          )
            throw Error("Invalid result options in " + file);
          if (!filter || entry.query === filter)
            tests.push({
              name: entry.name,
              file: entry.query,
              params: entry.params,
              ordered: entry.ordered,
              results: entry.results,
            });
        } else if (
          typeof entry?.source === "string" &&
          typeof entry.table === "string" &&
          /^[a-zA-Z_]\w*$/.test(entry.table) &&
          Number.isSafeInteger(entry.rows) &&
          entry.rows > 0
        ) {
          fixtures.push(
            fixtureFile(
              entry.table,
              resolve(dirname(path), entry.source),
              entry.rows,
            ),
          );
        } else throw Error("Invalid fixture or benchmark in " + file);
      }
    }
  } finally {
    hook.deregister();
  }
  if (!tests.length)
    throw Error(
      "No matching benchmarks in " + directory + ". Run clickbox bench init.",
    );
  if (new Set(tests.map((t) => t.name)).size !== tests.length)
    throw Error("Duplicate benchmark name");
  if (new Set(fixtures.map((t) => t.table)).size !== fixtures.length)
    throw Error("Duplicate fixture table");
  return { tests, fixtures };
});
const execGit = (root: string, args: string[]) =>
  execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });

/**
 * The commit a pull request changes. The tip of its base branch can hold work
 * that the pull request does not have, which would look like the opposite change.
 */
export function pullRequestBase(
  root: string,
  pr: { base: { sha: string }; head: { sha: string } },
  ref = "HEAD",
) {
  const resolved = (name: string) =>
    execGit(root, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      name + "^{commit}",
    ]).trim();
  const head = resolved(ref);
  // GitHub's merge ref joins the base branch and the pull request. Its first
  // parent is the base it contains, which can be newer than the event's.
  const [, ...parents] = execGit(root, ["rev-list", "--parents", "-n1", head])
    .trim()
    .split(" ");
  if (parents.length === 2 && parents[1] === pr.head.sha) return parents[0]!;
  const full =
    " Check out the full history, for example with fetch-depth: 0, or pass --compare <revision>.";
  // Missing history can hide the right commit behind an older one.
  if (
    execGit(root, ["rev-parse", "--is-shallow-repository"]).trim() !== "false"
  )
    throw Error(
      "Cannot find where this pull request branched off in a shallow clone." +
        full,
    );
  let tip;
  try {
    tip = resolved(pr.base.sha);
  } catch (cause) {
    throw Error(
      "The base commit " + pr.base.sha + " is not in this clone." + full,
      { cause },
    );
  }
  try {
    return execGit(root, ["merge-base", tip, head]).trim();
  } catch (cause) {
    // Git exits 1 without a message when there is no common commit.
    if ((cause as { status?: number }).status !== 1) throw cause;
    throw Error(
      "This pull request shares no history with its base branch. Pass --compare <revision> to choose what to compare with.",
      { cause },
    );
  }
}

export function snapshot(
  root: string,
  directory: string,
  tests: Trial[],
  ref?: string,
) {
  const git = (...args: string[]) => execGit(root, args);
  const commit = ref
    ? git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}").trim()
    : undefined;
  // Preserve the caller's path spelling (e.g. /var vs /private/var on macOS).
  const repo = commit
    ? resolve(root, git("rev-parse", "--show-cdup").trim())
    : root;
  function path(file: string) {
    const name = relative(repo, file).split(sep).join("/");
    if (name.startsWith("../")) throw Error("Expected input inside " + repo);
    return name;
  }
  const read = (file: string) =>
    commit
      ? git("show", commit + ":" + path(file))
      : readFileSync(file, "utf8");
  const files = commit
    ? git(
        "ls-tree",
        "-r",
        "--name-only",
        "-z",
        commit,
        "--",
        relative(root, directory) || ".",
      )
        .split("\0")
        .filter((f) => f.endsWith(".sql"))
        .map((f) => resolve(root, f))
    : Array.from(globSync("**/*.sql", { cwd: directory }), (f) =>
        resolve(directory, f),
      );
  if (!files.length)
    throw Error(
      "No SQL schema in " + directory + " at " + (ref ?? "working tree"),
    );
  const tracked = commit
    ? new Set(
        git(
          "ls-tree",
          "-r",
          "-z",
          "--name-only",
          commit,
          "--",
          ...tests.map((t) => relative(root, t.file)),
        )
          .split("\0")
          .map((f) => resolve(root, f)),
      )
    : undefined;
  return {
    commit,
    label: commit?.slice(0, 10) ?? "working tree",
    ddl: files.sort().map(read),
    queries: tests.map((t) =>
      tracked && !tracked.has(t.file)
        ? undefined
        : read(t.file).trim().replace(/;$/, ""),
    ),
  };
}
export type Snapshot = ReturnType<typeof snapshot>;
