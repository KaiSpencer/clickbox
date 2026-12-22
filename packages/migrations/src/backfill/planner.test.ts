import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { stoppedBy } from "../attempt.ts";
import { loadDefinition } from "./planner.ts";
import type { Spec } from "./ranges.ts";

const spec: Spec = {
  version: 2,
  source: "events",
  destination: "copies",
  range: { column: "id", type: "UInt64", from: 0, to: 10 },
  strategy: "range",
  batchSize: 5,
};
const where = "WHERE id >= {from:UInt64} AND id < {to:UInt64}";
const insert = `INSERT INTO copies (id, settings, outfile) SELECT id, settings, outfile FROM events ${where}`;
const verify = `SELECT count(settings) = 0 AS ok FROM copies ${where}`;
const loaded = (sql: string, check: string) =>
  Effect.result(loadDefinition("job", spec, sql, check));

it.effect("accepts columns that are called settings or outfile", () =>
  Effect.gen(function* () {
    expect((yield* loaded(insert, verify))._tag).toBe("Success");
  }),
);
it.effect.each([
  [insert + " SETTINGS max_threads = 1", verify],
  [insert.replace(" SELECT", " SETTINGS async_insert = 1 SELECT"), verify],
  [insert, verify + " SETTINGS max_threads = 1"],
  [
    insert,
    `SELECT (SELECT count() FROM copies ${where} SETTINGS max_threads = 1) = 0 AS ok`,
  ],
  [insert, verify + " INTO OUTFILE 'x'"],
] as const)("refuses the clause in %s; %s", ([sql, check]) =>
  Effect.gen(function* () {
    const result = yield* loaded(sql, check);
    expect(result._tag === "Failure" && String(result.failure.reason)).toMatch(
      /without SETTINGS or OUTFILE/,
    );
  }),
);

it("names the limit that stopped a batch", () => {
  const stopped = (reason: string | undefined, message: string) =>
    stoppedBy({ reason, cause: new Error(message) });
  expect(
    stopped(
      "TOO_MANY_ROWS",
      "Limit for rows to GROUP BY exceeded: has 100 rows, maximum: 10",
    ),
  ).toBe(
    " ClickHouse stopped it with TOO_MANY_ROWS, because of the setting max_rows_to_group_by.",
  );
  expect(
    stopped(
      "TOO_MANY_ROWS",
      "Limit for rows (controlled by 'max_rows_to_read' setting) exceeded",
    ),
  ).toContain("the setting max_rows_to_read.");
  expect(stopped("MEMORY_LIMIT_EXCEEDED", "secret")).toBe(
    " ClickHouse stopped it with MEMORY_LIMIT_EXCEEDED.",
  );
  expect(stopped("ACCESS_DENIED", "secret")).toBe("");
  expect(stopped(undefined, "socket hang up")).toBe("");
});
