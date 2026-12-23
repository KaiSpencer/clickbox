import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem } from "effect";
import { join } from "node:path";
import { cli } from "./fixtures.ts";
import { history } from "../tests/integration/bench-fixture.ts";
import { capture } from "../tests/integration/process.ts";
import {
  benchmark,
  pullRequest,
  read,
} from "../tests/integration/ci-fixture.ts";
import type { Report } from "../packages/cli/src/bench/engine.ts";

it.live(
  "bench compares two committed schemas and queries with real ClickHouse",
  () =>
    Effect.gen(function* () {
      const { root, base, head } = yield* history;
      const run = Effect.fn(function* (code: number, ...args: string[]) {
        const result = yield* capture(
          process.execPath,
          [cli, "bench", "--compare", base, "--head", head, "--json", ...args],
          root,
          {
            GITHUB_ACTIONS: "false",
            GITHUB_TOKEN: "",
            CLICKBOX_URL: "http://127.0.0.1:1",
          },
        );
        expect(result.status, result.stderr).toBe(code);
        const data = JSON.parse(result.stdout);
        expect(data).toMatchObject({
          schemaVersion: 1,
          revisions: { base, head },
          runs: 4,
          warmup: 1,
        });
        return data;
      });
      const data = yield* run(0, "--html", "report.html");
      expect(data.loads).toMatchObject([{ table: "events", count: 500000 }]);
      expect(data.cases).toHaveLength(9);
      expect(data.cases.slice(5)).toMatchObject([
        { name: "Rollup", changed: false },
        { name: "Ordered", changed: true },
        { name: "Unordered", changed: false },
        { name: "Ignored", changed: false, results: "ignore" },
      ]);
      const [tenant, lookup, changed, control, added] =
        data.cases as Report["cases"];
      expect(tenant).toMatchObject({
        name: "Tenant",
        changed: false,
        added: false,
      });
      expect(lookup).toMatchObject({ name: "Lookup", changed: false });
      // Check actual pruning for every measured pair. Wall clock noise cannot
      // establish (or disprove) that the new leading key changed the scan.
      for (const [indexed, scan] of [
        [tenant!.baseline, tenant!.candidate],
        [lookup!.candidate, lookup!.baseline],
      ] as const) {
        expect(indexed).toHaveLength(4);
        expect(scan).toHaveLength(4);
        for (const [i, sample] of indexed.entries()) {
          expect(sample.rows).toBeGreaterThan(0);
          expect(sample.rows).toBeLessThan(scan[i]!.rows / 2);
          expect(sample.bytes).toBeLessThan(scan[i]!.bytes);
          expect(sample.marks).toBeLessThan(scan[i]!.marks);
          expect(sample.ms).toBeGreaterThanOrEqual(0);
          expect(sample.memory).toBeGreaterThan(0);
        }
      }
      expect(tenant!.plans.baseline).toContain("PrimaryKey");
      expect(changed).toMatchObject({ name: "Changed", changed: true });
      expect(changed!.sql.candidate).toContain("+ 1");
      expect(control).toMatchObject({ name: "Control", changed: false });
      expect(added).toMatchObject({
        name: "Added",
        added: true,
        baseline: [],
        changed: false,
      });
      expect(added!.candidate).toHaveLength(4);
      expect(data.summary).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            title: "Tenant",
            regression: true,
            directions: expect.objectContaining({
              rows: "Regression",
              bytes: "Regression",
            }),
          }),
          expect.objectContaining({
            title: "Lookup",
            directions: expect.objectContaining({
              rows: "Improvement",
              bytes: "Improvement",
            }),
          }),
          expect.objectContaining({
            title: "Rollup",
            directions: expect.objectContaining({ rows: "Improvement" }),
          }),
          expect.objectContaining({
            title: "Changed",
            status: "Results changed",
          }),
          expect.objectContaining({ title: "Added", status: "New" }),
        ]),
      );
      const fs = yield* FileSystem.FileSystem;
      expect(yield* fs.readFileString(join(root, "report.html"))).toContain(
        "Results changed",
      );
      const git = Effect.fn(function* (...args: string[]) {
        const result = yield* capture(
          "git",
          [
            "-c",
            "user.name=Clickbox",
            "-c",
            "user.email=test@example.invalid",
            ...args,
          ],
          root,
        );
        expect(result.status, result.stderr).toBe(0);
        return result.stdout.trim();
      });
      // On a pull request the job summary names the commits it measured.
      yield* git("checkout", "-q", "--", "result.sql", "schema");
      const newer = yield* git(
        "commit-tree",
        base + "^{tree}",
        "-p",
        base,
        "-m",
        "Newer base",
      );
      const event = join(root, "event.json");
      const pullRequest = (sha: string) =>
        fs.writeFileString(
          event,
          JSON.stringify({
            pull_request: {
              number: 1,
              base: { ref: "main", sha },
              head: { sha: head, repo: null },
            },
          }),
        );
      const summary = Effect.fn(function* (name: string, ...args: string[]) {
        const path = join(root, name);
        const result = yield* capture(
          process.execPath,
          [cli, "bench", "tenant.sql", ...args],
          root,
          {
            GITHUB_ACTIONS: "true",
            GITHUB_TOKEN: "",
            GITHUB_EVENT_NAME: "pull_request",
            GITHUB_EVENT_PATH: event,
            GITHUB_STEP_SUMMARY: path,
          },
        );
        expect(result.status, result.stderr).toBe(0);
        return yield* fs.readFileString(path);
      });
      const short = (sha: string) => sha.slice(0, 8);
      // An explicit revision is compared as given, not from the merge base.
      yield* pullRequest(newer);
      expect(yield* summary("explicit.md", "--compare", newer)).toContain(
        "`main@" + short(newer) + "` → `" + short(head) + "` ·",
      );
      // A comparison the pull request is not about still names its commits.
      expect(yield* summary("custom.md", "--compare", base)).toMatch(
        new RegExp("^`" + short(base) + "` → `" + short(head) + "`\n\n"),
      );
      // GitHub's merge commit, made from a newer base than the event names.
      yield* pullRequest(base);
      const merge = yield* git(
        "commit-tree",
        head + "^{tree}",
        "-p",
        newer,
        "-p",
        head,
        "-m",
        "Merge PR",
      );
      yield* git("update-ref", "HEAD", merge);
      expect(yield* summary("merge.md")).toContain(
        "`main@" +
          short(newer) +
          "` → `" +
          short(head) +
          "` (measured at `" +
          short(merge) +
          "`) ·",
      );
      const regression = yield* run(1, "tenant.sql", "--fail-on-regression");
      expect(regression.cases).toMatchObject([
        { name: "Tenant", changed: false },
      ]);
      const difference = yield* run(1, "result.sql", "--fail-on-change");
      expect(difference.cases).toMatchObject([
        { name: "Changed", changed: true },
        { name: "Ignored", changed: false },
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("bench runs the gauntlet's schema and queries", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "clickbox-" });
    const source = join(import.meta.dirname, "gauntlet");
    const write = (path: string, text: string) =>
      fs.writeFileString(join(root, path), text);
    yield* fs.copy(join(source, "queries"), join(root, "queries"));
    yield* fs.makeDirectory(join(root, "schema"));
    yield* fs.makeDirectory(join(root, "benchmarks"));
    // Files run in path order, and a view needs its tables first.
    for (const [i, name] of [
      "players",
      "bets",
      "hours",
      "hours_mv",
      "months",
      "months_mv",
    ].entries())
      yield* fs.copyFile(
        join(source, "v1", name + ".sql"),
        join(root, "schema", `${i}_${name}.sql`),
      );
    yield* write(
      "benchmarks/bets.sql",
      (yield* fs.readFileString(join(source, "seed.sql")))
        .replace("{from:UInt64}", "0")
        .replace("{count:UInt64}", "20000"),
    );
    yield* write(
      "benchmarks/players.sql",
      "INSERT INTO players SELECT number, 'whale', 'p', 1, 0 FROM numbers(20)",
    );
    yield* write(
      "clickbox.config.ts",
      "export default { benchmarks: { iterations: 4, warmup: 1 } }",
    );
    // Bench sends parameters as they are, so `until` cannot use the ISO form
    // that run() needs.
    yield* write(
      "benchmarks/gauntlet.bench.ts",
      `import everything from "../queries/everything.sql"
import timeline from "../queries/timeline.sql"
import shapes from "../queries/shapes.sql"
export default [
  {table:"players",source:"players.sql",rows:20},
  {table:"bets",source:"bets.sql",rows:20000},
  {name:"Everything",query:everything,ordered:true,params:{depth:5,since:"2024-01-01",players:[1,2,3],tags:["k1","k2","k3"],floor:"0",top:3}},
  {name:"Timeline",query:timeline,ordered:true,params:{until:"2025-01-01 00:00:00",n:1000}},
  {name:"Shapes",query:shapes,ordered:true,params:{below:100n}},
]`,
    );
    const result = yield* capture(
      process.execPath,
      [cli, "bench", "--json"],
      root,
      { GITHUB_ACTIONS: "false", GITHUB_TOKEN: "" },
    );
    expect(result.status, result.stderr).toBe(0);
    const { cases } = JSON.parse(result.stdout) as Report;
    expect(cases.map((c) => [c.name, c.candidate.length])).toEqual([
      ["Everything", 4],
      ["Timeline", 4],
      ["Shapes", 4],
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("ci adds the benchmarks of a pull request to its comment", () =>
  Effect.gen(function* () {
    const sql = "SELECT sum(size) AS n FROM events WHERE id = 7";
    const pr = yield* pullRequest(
      { [read]: sql.replace("AS", "+ 1 AS") },
      {
        ...benchmark,
        [read]: sql,
        "clickbox.config.ts":
          "export default { benchmarks: { iterations: 4, warmup: 1 } }",
      },
    );
    const env = { DOCKER_HOST: process.env.DOCKER_HOST };
    const { writes, stdout } = yield* pr.run(
      0,
      ["--json", "--html", "bench.html"],
      env,
    );
    expect(JSON.parse(stdout)).toMatchObject({
      problems: [],
      reviews: [],
      unchecked: [],
      benchmarks: {
        compared: true,
        cases: [{ name: "Read", changed: true, fails: false }],
      },
    });
    const [running, done] = writes;
    expect(writes).toHaveLength(2);
    expect(running).toContain("⏳ Running");
    expect(done).toContain("## Clickbox: 1 benchmark with other results");
    expect(done).toContain("| 🟡 `Read` |");
    expect(done).not.toContain("SELECT");
    expect(pr.state.comments).toHaveLength(1);
    const html = yield* pr.fs.readFileString(join(pr.project, "bench.html"));
    expect(html).toContain("+ 1 AS n");
    // The project can refuse that.
    const refused = yield* pr.run(1, ["--fail-on", "results"], env);
    expect(refused.stdout).toContain("| 🟡 `Read` |");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live(
  "bench loads data files",
  () =>
    Effect.gen(function* () {
      const { root, write } = yield* history;
      const columns = "(id UInt64, tenant UInt64) ENGINE=MergeTree ORDER BY id";
      yield* write("schema/events.sql", "CREATE TABLE events " + columns);
      yield* write("schema/lines.sql", "CREATE TABLE lines " + columns);
      yield* write("schema/half.sql", "CREATE TABLE half " + columns);
      // Loading lines writes to events too, after events was loaded.
      yield* write(
        "schema/view.sql",
        "CREATE MATERIALIZED VIEW view TO events AS SELECT * FROM lines",
      );
      // ClickHouse cannot read this one.
      yield* write(
        "schema/known.sql",
        "CREATE TABLE known (id UInt64) ENGINE=Set",
      );
      yield* write("benchmarks/known.sql", "SELECT number FROM numbers(3)");
      yield* write(
        "benchmarks/half.sql",
        "SELECT number, 1 FROM numbers({offset:UInt64}, {size:UInt64}) WHERE number % 2 = 0",
      );
      yield* write("benchmarks/events.csv", "1,1\n2,1\n3,2\n");
      yield* write(
        "benchmarks/lines.jsonl",
        '{"id":1,"tenant":1}\n{"id":2,"tenant":1}\n',
      );
      yield* write("lines.sql", "SELECT id FROM lines");
      yield* write(
        "benchmarks/example.bench.ts",
        `import lines from "../lines.sql"
 export default [
 {table:"events",source:"events.csv",rows:1},
 {table:"lines",source:"lines.jsonl",rows:1},
 {table:"half",source:"half.sql",rows:1000},
 {table:"known",source:"known.sql",rows:1},
 {name:"Lines",query:lines,params:{}}
 ]`,
      );
      const result = yield* capture(
        process.execPath,
        [cli, "bench", "--json"],
        root,
        { GITHUB_ACTIONS: "false", GITHUB_TOKEN: "" },
      );
      expect(result.status, result.stderr).toBe(0);
      const { loads } = JSON.parse(result.stdout) as Report;
      expect(loads.map(({ table, count }) => [table, count])).toEqual([
        ["events", 5],
        ["lines", 2],
        ["half", 500],
        ["known", 3],
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000,
);
