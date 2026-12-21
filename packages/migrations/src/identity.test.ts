import { Effect } from "effect";
import { it, expect } from "@effect/vitest";
import { recordedIdentities, tableIds } from "./schema.ts";
import type { MigrationSteps } from "./source.ts";

it.effect("tracks UUIDs through a rename, drop and reuse of a name", () =>
  Effect.gen(function* () {
    const step = { digest: "digest", sql: "", target: "events" };
    const create = { ...step, kind: "create", path: "a" } as const;
    const steps: MigrationSteps = [
      create,
      { ...step, kind: "renameTable", to: "archive", path: "b" },
      { ...create, path: "c" },
      { ...step, kind: "dropTable", target: "archive", path: "d" },
    ];
    const a = crypto.randomUUID(),
      b = crypto.randomUUID();
    const events = [b, a].map((uuid) => ({
      phase: "succeeded" as const,
      path: uuid === a ? "a" : "c",
      digest: step.digest,
      attempt: crypto.randomUUID(),
      table_ids: tableIds([{ name: "events", uuid }]),
    }));
    expect(yield* recordedIdentities(steps.slice(0, 3), events)).toEqual(
      new Map([
        ["archive", a],
        ["events", b],
      ]),
    );
    expect(yield* recordedIdentities(steps, events)).toEqual(
      new Map([["events", b]]),
    );
    expect(yield* recordedIdentities(steps, [])).toEqual(new Map());
    expect(
      tableIds([
        { name: "events", uuid: "00000000-0000-0000-0000-000000000000" },
      ]),
    ).toBe("[]");
  }),
);
