import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem } from "effect";
import { join } from "node:path";
import { cli } from "./fixtures.ts";
import { history } from "../tests/integration/bench-fixture.ts";
import { capture } from "../tests/integration/process.ts";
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
