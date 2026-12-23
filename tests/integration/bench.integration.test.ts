import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem } from "effect";
import { join, resolve } from "node:path";
import { capture } from "./process.ts";
import { history } from "./bench-fixture.ts";
import { snapshot } from "../../packages/cli/src/bench/workload.ts";
import { pullRequestBase } from "../../packages/cli/src/git.ts";

it.live(
  "resolves each Git tree independently without mutating the checkout",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { root, base, head, commit } = yield* history;
      const tests = ["result", "new"].map((name) => ({
        name,
        file: join(root, name + ".sql"),
        params: {},
      }));
      const read = (ref?: string) =>
        snapshot(root, join(root, "schema"), tests, ref);
      expect(read(base)).toMatchObject({
        commit: base,
        ddl: [expect.stringContaining("(tenant,id)")],
        queries: ["SELECT sum(id) AS value FROM events", undefined],
      });
      expect(read("main")).toEqual(read(head));
      expect(read("HEAD~1")).toEqual(read(base));
      expect(read(head)).toMatchObject({
        commit: head,
        ddl: [
          expect.stringContaining("(id,tenant)"),
          expect.stringContaining("CREATE MATERIALIZED VIEW"),
        ],
        queries: [
          "SELECT sum(id) + 1 AS value FROM events",
          "SELECT count() FROM events",
        ],
      });
      expect(read()).toMatchObject({
        label: "working tree",
        ddl: [
          "INVALID SCHEMA",
          expect.stringContaining("CREATE MATERIALIZED VIEW"),
        ],
      });
      expect(yield* fs.readFileString(join(root, "result.sql"))).toBe(
        "INVALID QUERY",
      );

      yield* fs.writeFile(join(root, "result.sql"), Buffer.from([0x31, 0xff]));
      const stray = yield* commit("Add a byte that is not UTF-8");
      const refused = "result.sql: The byte 0xFF at line 1, column 2";
      expect(() => read()).toThrow(refused);
      expect(() => read(stray)).toThrow(refused);
      // An earlier version could run it.
      expect(
        snapshot(root, join(root, "schema"), tests, stray, true).queries[0],
      ).toBe("1\uFFFD");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "rejects unresolved comparisons before Docker or GitHub publication",
  () =>
    Effect.gen(function* () {
      const { root, base, head, write } = yield* history;
      const event = join(root, "event.json");
      yield* write(
        "event.json",
        JSON.stringify({
          pull_request: {
            number: 1,
            base: { ref: "main", sha: base },
            head: { sha: head, repo: null },
          },
        }),
      );
      const path = join(root, "summary.md");
      const check = Effect.fn(function* (
        args: string[],
        pattern: RegExp,
        ci = false,
      ) {
        const result = yield* capture(
          process.execPath,
          [resolve("packages/cli/dist/index.js"), "bench", "--json", ...args],
          root,
          {
            GITHUB_ACTIONS: String(ci),
            GITHUB_TOKEN: "",
            GITHUB_EVENT_NAME: "pull_request",
            GITHUB_EVENT_PATH: event,
            GITHUB_STEP_SUMMARY: path,
            DOCKER_HOST: "unix:///does-not-exist",
          },
        );
        expect(result.status, result.stderr).toBe(2);
        expect(result.stdout).toBe("");
        expect(result.stderr).toMatch(pattern);
        expect(result.stderr).not.toContain("docker run");
      });
      yield* check(["--head", head], /Expected --compare/);
      yield* check(
        ["--compare", base, "--head", "unknown-revision"],
        /unknown-revision/,
      );
      yield* check(
        ["--compare", head, "--head", base],
        /Missing query.*new.sql/,
        true,
      );
      yield* check(
        ["--compare", base, "--head", head, "absent.sql"],
        /No matching benchmarks/,
      );
      yield* write(
        "benchmarks/duplicate.bench.ts",
        'import q from "../tenant.sql"; export default [{name:"Tenant",query:q,params:{}}]',
      );
      yield* check(
        ["--compare", base, "--head", head],
        /Duplicate benchmark name/,
      );
      expect(yield* (yield* FileSystem.FileSystem).exists(path)).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("compares a pull request with the commit it branched from", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({
      prefix: "clickbox-bench-base-",
    });
    const git = Effect.fn(function* (cwd: string, ...args: string[]) {
      const config = [
        "user.name=Clickbox",
        "user.email=test@example.invalid",
        "commit.gpgsign=false",
        "core.hooksPath=/dev/null",
      ].flatMap((value) => ["-c", value]);
      const result = yield* capture("git", [...config, ...args], cwd);
      if (result.status !== 0) throw Error(result.stderr);
      return result.stdout.trim();
    });
    const origin = join(root, "origin");
    yield* fs.makeDirectory(origin);
    yield* git(origin, "init", "-q", "-b", "main");
    const commit = Effect.fn(function* (name: string) {
      yield* git(origin, "commit", "-q", "--allow-empty", "-m", name);
      return yield* git(origin, "rev-parse", "HEAD");
    });
    yield* commit("Start");
    const fork = yield* commit("Fork");
    yield* git(origin, "checkout", "-q", "-b", "feature");
    yield* commit("First change");
    const head = yield* commit("Second change");
    yield* git(origin, "checkout", "-q", "main");
    const event = yield* commit("Main moves on");
    const pr = { base: { sha: event }, head: { sha: head } };

    expect(pullRequestBase(origin, pr, "feature")).toBe(fork);
    // Nothing on main since the branch started.
    expect(
      pullRequestBase(origin, { ...pr, base: { sha: fork } }, "feature"),
    ).toBe(fork);

    // GitHub can merge into a newer base than the event names.
    const newer = yield* commit("Main moves again");
    yield* git(origin, "checkout", "-q", "-b", "merge");
    yield* git(origin, "merge", "-q", "--no-ff", "-m", "Merge PR", "feature");
    expect(pullRequestBase(origin, pr)).toBe(newer);

    // Merging main into the branch moves the comparison to that commit.
    yield* git(origin, "checkout", "-q", "-b", "updated", "feature");
    yield* git(origin, "merge", "-q", "--no-ff", "-m", "Update", event);
    const updated = yield* git(origin, "rev-parse", "HEAD");
    expect(
      pullRequestBase(origin, { base: { sha: newer }, head: { sha: updated } }),
    ).toBe(event);

    const clone = Effect.fn(function* (name: string, ...args: string[]) {
      const path = join(root, name);
      yield* git(root, "clone", "-q", ...args, "file://" + origin, path);
      return path;
    });
    // A merge commit needs only its parents.
    const pair = yield* clone("pair", "--depth=2", "--branch=merge");
    expect(pullRequestBase(pair, pr)).toBe(newer);
    const single = yield* clone("single", "--depth=1", "--branch=merge");
    expect(() => pullRequestBase(single, pr)).toThrow(
      /shallow.*fetch-depth: 0/,
    );
    const shallow = yield* clone(
      "shallow",
      "--depth=2",
      "--no-single-branch",
      "--branch=feature",
    );
    expect(() => pullRequestBase(shallow, pr)).toThrow(/shallow clone/);
    const eventPath = join(root, "event.json");
    yield* fs.writeFileString(
      eventPath,
      JSON.stringify({ pull_request: { number: 1, ...pr } }),
    );
    const bench = (...args: string[]) =>
      capture(
        process.execPath,
        [resolve("packages/cli/dist/index.js"), "bench", ...args],
        shallow,
        {
          GITHUB_ACTIONS: "true",
          GITHUB_TOKEN: "",
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_EVENT_PATH: eventPath,
          DOCKER_HOST: "unix:///does-not-exist",
        },
      );
    const stopped = yield* bench();
    expect(stopped.status).toBe(2);
    expect(stopped.stderr).toMatch(/shallow clone.*fetch-depth: 0/);
    // An explicit revision is used as given, so it needs no history.
    const explicit = yield* bench("--compare", event);
    expect(explicit.stderr).toMatch(/No matching benchmarks/);
    expect(explicit.stderr).not.toContain("shallow clone");

    const branch = yield* clone(
      "branch",
      "--single-branch",
      "--branch=feature",
    );
    expect(() => pullRequestBase(branch, pr)).toThrow(
      new RegExp(event + " is not in this clone"),
    );
    yield* git(origin, "checkout", "-q", "--orphan", "unrelated");
    const unrelated = yield* commit("Unrelated");
    expect(() =>
      pullRequestBase(origin, { ...pr, head: { sha: unrelated } }),
    ).toThrow(/shares no history/);
  }).pipe(Effect.provide(NodeServices.layer)),
);
