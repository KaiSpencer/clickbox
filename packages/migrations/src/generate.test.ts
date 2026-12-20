import * as Effect from "effect/Effect";
import { expect, it } from "@effect/vitest";
import { fault } from "./changes.ts";
import { nameFaults } from "./generate.ts";

const named = (path: string, names: string[]) =>
  Effect.flip(
    nameFaults("live.sql", names)(Effect.fail(fault(path, "Unsupported"))),
  );

it.effect("a fault in a temporary file names the object of its statement", () =>
  Effect.gen(function* () {
    const names = ["events", "counts"];
    expect((yield* named("live.sql#00000002", names)).path).toBe("counts");
    expect((yield* named("live.sql", ["events"])).path).toBe("events");
    // Faults in any other file keep their path.
    const other = "001/migration.sql#00000002";
    expect((yield* named(other, names)).path).toBe(other);
  }),
);

it.effect(
  "a file that could not be split into statements names no object",
  () =>
    Effect.gen(function* () {
      const error = yield* named("live.sql", ["events", "counts"]);
      expect(error.path).toBe("live.sql");
    }),
);
