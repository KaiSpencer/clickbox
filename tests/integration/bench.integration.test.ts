import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem } from "effect";
import { join, resolve } from "node:path";
import { capture } from "./process.ts";
import { history } from "./bench-fixture.ts";
import { snapshot } from "../../packages/cli/src/bench/workload.ts";

it.live(
  "resolves each Git tree independently without mutating the checkout",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { root, base, head } = yield* history;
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
