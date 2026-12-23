import { expect, vi, afterEach } from "vitest";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { canonical, inserted, type Report } from "./engine.ts";
import { markdown, summary, verdict } from "./report.ts";
import { publish, body } from "./github.ts";

afterEach(() => {
  vi.unstubAllEnvs();
});
const sample = { ms: 10, rows: 20000, bytes: 200000, marks: 3, memory: 1000 };
const base = Array.from({ length: 10 }, () => sample);
it("counts the rows of a batch that its table received", () => {
  expect(inserted(1000, "1000")).toBe(1000);
  // A query that filters, a view that writes as many again, and both.
  expect(inserted(1000, "250")).toBe(250);
  expect(inserted(1000, "2000")).toBe(1000);
  expect(inserted(1000, "500")).toBe(500);
  expect(inserted(1000, "0")).toBe(0);
  expect(inserted(1000, undefined)).toBe(1000);
});
it("compares raw values and types without losing duplicate or integer precision", () => {
  const value = (rows: string) => canonical('["id"]\n["UInt64"]\n' + rows);
  expect(value("[1]\n[2]")).toBe(value("[2]\n[1]"));
  expect(canonical('["id"]\n["UInt64"]\n[2]\n[1]', true)).not.toBe(
    value("[1]\n[2]"),
  );
  expect(value("[1]\n[1]")).not.toBe(value("[1]"));
  expect(value("[9007199254740992]")).not.toBe(value("[9007199254740993]"));
  expect(value("[1]")).not.toBe(canonical('["id"]\n["Int64"]\n[1]'));
});
it("ignores individual spikes and surfaces opposing changes", () => {
  const slower = { ...sample, ms: 18 };
  expect(verdict(base, [slower, ...base.slice(1)])).toMatchObject({
    status: "Stable",
  });
  expect(
    verdict(
      base,
      base.map(() => slower),
    ),
  ).toMatchObject({ regression: true });
  expect(
    verdict(
      base,
      base.map(() => slower),
      { duration: "90%" },
    ),
  ).toMatchObject({ regression: false });
  expect(
    verdict(
      base,
      base.map(() => ({ ...slower, rows: 1000 })),
    ),
  ).toMatchObject({ status: "Trade-off", regression: true });
});
it("reports result changes without exposing query text or plans", () => {
  const pair = { baseline: "private", candidate: "private" };
  const r: Report = {
    version: "26.8",
    runs: 10,
    warmup: 2,
    base: "123",
    head: "456",
    loads: [],
    sizes: { baseline: 0, candidate: 0 },
    cases: [
      {
        baseline: base,
        candidate: base,
        sql: pair,
        plans: pair,
        added: false,
        results: "report",
        name: "Monthly (30 days) | @team",
        changed: true,
      },
    ],
  };
  const md = markdown(r, summary(r, {}));
  expect(md).toContain("Results changed");
  expect(md).not.toMatch(/@team|private/);
  expect(md).toContain("`Monthly (30 days)");
  expect(md).toContain("| Duration (ms) |");
  // Outside code, GitHub can turn a name into a link.
  expect(md.match(/Monthly/g)).toHaveLength(2);
  expect(md.replace(/`[^`]*`|<code>.*?<\/code>/g, "")).not.toContain("Monthly");
});
const pr = {
  number: 8,
  head: { sha: "abcd1234", repo: { full_name: "owner/repo" } },
  base: { sha: "98765432", ref: "main" },
};
it.effect(
  "creates then replaces the bot comment, ignoring stale finishes, forks and opt-outs",
  () =>
    Effect.gen(function* () {
      vi.stubEnv("GITHUB_TOKEN", "test")
        .stubEnv("GITHUB_REPOSITORY", "owner/repo")
        .stubEnv("GITHUB_ACTOR", "owner");
      const writes: string[] = [];
      const comments = [
        { id: 1, user: { login: "someone" }, body: body(pr, "forged") },
      ];
      let current = pr;
      const api = (path: string, method?: string, message?: string) =>
        Effect.sync(() => {
          if (!method) return path.startsWith("/pulls/") ? current : comments;
          writes.push(method + " " + path);
          comments.push({
            id: 22,
            user: { login: "github-actions[bot]" },
            body: message!,
          });
        });
      yield* publish(pr, "pending", false, undefined, api);
      yield* publish(
        pr,
        "results",
        false,
        { base: "feedbeef99", head: pr.head.sha },
        api,
      );
      expect(comments.at(-1)?.body).toContain("`main@feedbeef` → `abcd1234` ·");
      // Until the comparison is resolved, only the branch is known.
      expect(comments[1]?.body).toContain("`main` → `abcd1234` ·");
      yield* publish(pr, "skip", true, undefined, api);
      yield* publish(
        { ...pr, head: { ...pr.head, repo: { full_name: "fork/repo" } } },
        "fork",
        false,
        undefined,
        api,
      );
      current = { ...pr, head: { ...pr.head, sha: "next" } };
      yield* publish(pr, "stale", false, undefined, api);
      expect(writes).toEqual([
        "POST /issues/8/comments",
        "PATCH /issues/comments/22",
      ]);
    }),
);
