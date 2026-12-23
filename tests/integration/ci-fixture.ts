import { Effect, FileSystem } from "effect";
import { dirname, join, resolve } from "node:path";
import type { Report } from "../../packages/cli/src/ci/report.ts";
import { githubApi, pullRequestEvent, workflowEnv } from "./github-api.ts";
import { capture } from "./process.ts";
import { expect } from "vitest";

export const cli = resolve("packages/cli/dist/index.js");
export const first = "migrations/20260101000000_initial/migration.sql";
export const second = "migrations/20260102000000_second/migration.sql";
export const projectId = '{"id":"11111111-1111-4111-8111-111111111111"}';
export const events =
  "CREATE TABLE events (id UInt32, day Date, size UInt32, note String) ENGINE = MergeTree ORDER BY id;";
export const totals =
  "CREATE TABLE totals (day Date, n UInt64) ENGINE = MergeTree ORDER BY day;";

// A repository whose main branch has one migration and two queries.
export const repository = Effect.fn(function* (
  files: Record<string, string> = {
    [first]: events + "\n" + totals,
    "queries/read.sql": "SELECT id, size FROM events",
    "queries/note.sql": "SELECT note FROM events",
  },
  directory = "",
) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "clickbox-ci-" });
  const project = join(root, directory);
  const git = Effect.fn(function* (...args: string[]) {
    const config = [
      "user.name=Clickbox",
      "user.email=test@example.invalid",
      "commit.gpgsign=false",
      "core.hooksPath=/dev/null",
    ].flatMap((value) => ["-c", value]);
    const result = yield* capture("git", [...config, ...args], root);
    if (result.status !== 0) throw Error(result.stderr);
    return result.stdout.trim();
  });
  const write = Effect.fn(function* (changes: Record<string, string>) {
    for (const [path, text] of Object.entries(changes)) {
      const file = join(project, path);
      yield* fs.makeDirectory(dirname(file), { recursive: true });
      yield* fs.writeFileString(file, text);
    }
  });
  const commit = Effect.fn(function* (changes: Record<string, string>) {
    yield* write(changes);
    yield* git("add", "-A");
    yield* git("commit", "-q", "--allow-empty", "-m", "Change");
    return yield* git("rev-parse", "HEAD");
  });
  const run = Effect.fn(function* (
    args: string[],
    env: NodeJS.ProcessEnv = {},
  ) {
    return yield* capture(process.execPath, [cli, "ci", ...args], project, {
      // An address that nothing answers proves that no server is needed.
      CLICKBOX_URL: "http://default:secret@127.0.0.1:1",
      GITHUB_ACTIONS: "false",
      ...env,
    });
  });
  const report = Effect.fn(function* (exit: number, ...args: string[]) {
    const result = yield* run(["--base", "main", "--json", ...args]);
    expect(result.status, result.stdout + result.stderr).toBe(exit);
    expect(result.stdout + result.stderr).not.toContain("secret");
    return JSON.parse(result.stdout) as Report;
  });
  yield* git("init", "-q", "-b", "main");
  const base = yield* commit({
    "migrations/.clickbox.json": projectId,
    ".gitignore": ".clickbox/\n",
    ...files,
  });
  yield* git("checkout", "-q", "-b", "feature");
  return { fs, root, project, git, write, commit, run, report, base };
});
export const mapper = (options: object, rest: object = {}) =>
  JSON.stringify({
    contentMappers: [{ package: "clickbox-cli", options }],
    ...rest,
  });
export const job = (
  name: string,
  source: string,
  requires = "20260102000000_change",
  column = "id",
) => ({
  [`backfills/${name}/backfill.json`]: JSON.stringify({
    version: 2,
    source,
    destination: "totals",
    requires,
    range: { column, type: "UInt64", from: 0, to: 10 },
    strategy: "range",
    batchSize: 5,
  }),
  [`backfills/${name}/backfill.sql`]: `INSERT INTO totals (day, n) SELECT day, count() FROM ${source}
WHERE ${column} >= {from:UInt64} AND ${column} < {to:UInt64} GROUP BY day`,
  [`backfills/${name}/verify.sql`]: "SELECT {from:UInt64} < {to:UInt64} AS ok",
});
export const unknownRun = {
  part: "Backfill job history",
  reason:
    "Whether it has already run, or still can, depends on the database. Run clickbox backfill status history against it.",
  failed: false,
};
export const kinds = (findings: Report["reviews"]) =>
  findings.map((f) => [f.kind, f.subject]);

export const read = "queries/read.sql";
export const benchmark = {
  "benchmarks/events.sql":
    "SELECT number, today(), 1, '' FROM numbers({offset:UInt64}, {size:UInt64})",
  "benchmarks/read.bench.ts": `import read from "../queries/read.sql";
export default [
  { table: "events", source: "events.sql", rows: 100 },
  { name: "Read", query: read, params: {} },
];`,
};
// A pull request that GitHub runs a workflow for.
export const pullRequest = Effect.fn(function* (
  changes: Record<string, string>,
  files: Record<string, string> = {},
) {
  const made = yield* repository({
    [first]: events + "\n" + totals,
    [read]: "SELECT id FROM events",
    ...files,
  });
  const head = yield* made.commit(changes);
  const api = yield* githubApi(head);
  const event = join(made.root, ".git", "event.json");
  const describe = (repo?: string) =>
    made.fs.writeFileString(event, pullRequestEvent(made.base, head, repo));
  yield* describe();
  const env = {
    ...workflowEnv(api.url, event),
    // Benchmarks cannot start here.
    DOCKER_HOST: "unix:///does-not-exist",
  };
  const run = Effect.fn(function* (
    exit: number,
    args: string[] = [],
    over: NodeJS.ProcessEnv = {},
  ) {
    const from = api.state.writes.length;
    const result = yield* made.run(args, { ...env, ...over });
    expect(result.status, result.stdout + result.stderr).toBe(exit);
    return { ...result, writes: api.state.writes.slice(from) };
  });
  return { ...made, ...api, head, describe, env, run };
});
