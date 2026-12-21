import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { cases } from "./drift/cases.ts";
import { drifted, fragment, reconcile, refusal } from "./drift/fixtures.ts";
import { serverTests } from "./server.ts";

// Detection, blocked deployment, and acceptance as generated history.
serverTests("Drift kinds", (it) => {
  for (const c of cases) {
    it.effect(c.name + ": diff names it, apply is blocked, accept", () =>
      Effect.gen(function* () {
        const project = yield* drifted(c.drift);
        const diff = yield* project.run(["schema", "diff"]);
        expect(diff.code).toBe(1);
        expect(diff.out).toEqual({
          changes: c.diff.map((d) => ({
            name: d.name,
            change: d.change,
            ...(d.change === "added" ? {} : { before: fragment(d.before) }),
            ...(d.after === null ? {} : { after: fragment(d.after) }),
          })),
        });
        const blocked = yield* project.pending();
        expect(blocked.result).toEqual({
          code: 1,
          out: {
            error:
              c.diff.map((d) => d.name).join(", ") +
              ": Managed schema drift. Run clickbox schema diff before deploying.",
          },
        });
        expect(yield* project.exists("marker")).toBe(0);
        yield* project.setAside(blocked.name);
        if ("refused" in c.accept) yield* refusal(project, "accept", c.accept);
        if (c.refusal) yield* c.refusal(project);
        if ("refused" in c.accept) return;
        const done = yield* reconcile(
          project,
          "accept",
          c.accept.args,
          c.accept.risks,
        );
        expect(done.path).toContain("_accept_drift/migration.sql");
        expect(done.guidance).toMatch(/^Update the definition in schema\//);
        yield* project.clean();
      }),
    );
  }
});
