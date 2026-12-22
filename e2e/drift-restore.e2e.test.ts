import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { cases } from "./drift/cases.ts";
import { drifted, reconcile, refusal } from "./drift/fixtures.ts";
import { emptyProject, serverTests } from "./server.ts";

// Repair plans, confirmation, and the data they must preserve.
serverTests("Drift kinds", (it) => {
  it.effect("restores consecutive leading columns with their defaults", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration(
        "initial",
        "CREATE TABLE leading (a UInt32, b String DEFAULT 'hello', id UInt32) ENGINE=MergeTree ORDER BY id",
      );
      yield* project.exec(["migrate", "apply"]);
      yield* project.command(
        "ALTER TABLE leading DROP COLUMN a, DROP COLUMN b",
      );
      const preview = yield* project.exec(["schema", "restore"]);
      expect(preview.sql).toEqual([
        "ALTER TABLE leading ADD COLUMN a UInt32 FIRST;",
        "ALTER TABLE leading ADD COLUMN b String DEFAULT 'hello' AFTER a;",
      ]);
      yield* project.exec([
        "schema",
        "restore",
        "--confirm",
        preview.confirmation,
      ]);
      yield* project.exec(["schema", "diff"]);
    }),
  );
  it.effect("restore never drops a drifted view's inner table", () =>
    Effect.gen(function* () {
      const project = yield* drifted([
        "DROP VIEW counts",
        "CREATE MATERIALIZED VIEW counts ENGINE=MergeTree ORDER BY id AS SELECT id, count() AS c FROM events GROUP BY id",
      ]);
      yield* project.command("INSERT INTO events (id) VALUES (3)");
      const result = yield* project.refused([
        "schema",
        "restore",
        "--preserve-history",
        "--allow-destructive",
      ]);
      expect(result.error).toMatch(/without an explicit TO table/);
      expect(yield* project.rows("SELECT id FROM counts")).toEqual([{ id: 3 }]);
    }),
  );
  it.effect("restore keeps the rows of a view that took its place", () =>
    Effect.gen(function* () {
      const project = yield* drifted([
        "DROP VIEW counts",
        // The column to is no TO clause.
        "CREATE MATERIALIZED VIEW counts REFRESH EVERY 1 YEAR APPEND ENGINE=MergeTree ORDER BY to + 1 EMPTY AS SELECT id AS to FROM events",
      ]);
      yield* project.command("INSERT INTO counts VALUES (7)");
      const result = yield* project.refused([
        "schema",
        "restore",
        "--preserve-history",
        "--allow-destructive",
      ]);
      expect(result.error).toMatch(/without an explicit TO table/);
      expect(yield* project.rows("SELECT to FROM counts")).toEqual([{ to: 7 }]);
    }),
  );
  for (const c of cases) {
    it.effect(c.name + ": restore", () =>
      Effect.gen(function* () {
        const project = yield* drifted(c.drift);
        if ("refused" in c.restore) {
          yield* refusal(project, "restore", c.restore);
          return;
        }
        yield* reconcile(project, "restore", c.restore.args, c.restore.risks);
        // Restore repairs the target without adding history.
        expect((yield* project.ok(["migrate", "status"])).applied).toBe(3);
        yield* project.clean();
        if (c.restored) yield* c.restored(project);
      }),
    );
  }
});
