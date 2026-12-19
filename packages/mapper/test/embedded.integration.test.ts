import { globSync } from "node:fs";
import { resolve } from "node:path";
import { Layer } from "effect";
import { layer, expect } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AnalysisEngine } from "@clickbox/core";
import { analyze } from "@clickbox/analyzer";
import { Effect } from "effect";
import {
  Projects,
  openProject,
  engineFor,
  closeProject,
} from "@clickbox/analyzer/project";

layer(Layer.merge(NodeServices.layer, Projects.layer), {
  excludeTestServices: true,
})("embedded mapper", (it) => {
  it.effect("mapper reopens isolated read-only schemas with seeds", () =>
    Effect.gen(function* () {
      for (const key of ["first", "second", "first"]) {
        const project = yield* openProject(
          key,
          "e2e/tsconfig.json",
          "migrations",
        );
        expect(project.configIdentity).toMatch(/^embedded-/);
        expect([...project.watchedFiles].sort()).toEqual(
          globSync("e2e/migrations/*/*.sql")
            .map((file) => resolve(file))
            .sort(),
        );
        const context = yield* engineFor(key);
        yield* Effect.gen(function* () {
          const db = yield* AnalysisEngine;
          expect(
            yield* db.rows("SELECT name FROM events ORDER BY id", {}),
          ).toEqual([
            { name: "failed" },
            { name: "sent" },
            { name: "queued" },
            { name: "failed" },
            { name: "sent" },
            { name: "delivered" },
          ]);
          yield* Effect.flip(db.rows("DROP TABLE events", {}));
          const result = yield* analyze(
            "SELECT name FROM events WHERE id = {id:UInt64}",
          );
          expect(result.row.name).toBe("String");
          expect(result.params.id).toBe("UInt64");
          yield* Effect.flip(analyze("SELECT missing FROM events"));
        }).pipe(Effect.provideContext(context));
      }
      yield* closeProject("first");
      yield* closeProject("second");
    }),
  );
});
