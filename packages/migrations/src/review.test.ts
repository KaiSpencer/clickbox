import { Effect } from "effect";
import { expect, it } from "@effect/vitest";
import { platform } from "@clickbox/core/platform";
import { parseChanges } from "./generate.ts";
import { review } from "./review.ts";
import { validateDeployment } from "./validate.ts";

const reviewed = (...sql: string[]) =>
  Effect.gen(function* () {
    const steps = yield* parseChanges(sql);
    const views = yield* validateDeployment(steps);
    return steps.map((step) => review(step, views));
  }).pipe(Effect.scoped, Effect.provide(platform));

const events =
  "CREATE TABLE events (id UInt32, day Date, note String) ENGINE = MergeTree ORDER BY id;";

it.effect("reviews data loss, rewrites and new columns without a server", () =>
  Effect.gen(function* () {
    const result = yield* reviewed(
      events,
      "ALTER TABLE events ADD COLUMN total UInt32;",
      "ALTER TABLE events MODIFY COLUMN total UInt64;",
      "ALTER TABLE events DROP COLUMN note;",
    );
    expect(result).toEqual([
      { warnings: [], backfill: undefined },
      { warnings: [], backfill: undefined },
      {
        warnings: ["This change may rewrite stored data."],
        backfill: undefined,
      },
      { warnings: ["Stored values will be lost."], backfill: undefined },
    ]);
  }),
);

it.effect("reports each warning of one statement once", () =>
  Effect.gen(function* () {
    const result = yield* reviewed(
      events,
      "ALTER TABLE events DROP COLUMN note, DROP COLUMN day;",
    );
    expect(result.at(-1)?.warnings).toEqual(["Stored values will be lost."]);
  }),
);

it.effect("reports missing history for incremental views only", () =>
  Effect.gen(function* () {
    const totals =
      "CREATE TABLE totals (day Date, n UInt64) ENGINE = MergeTree ORDER BY day;";
    const select =
      " TO totals AS SELECT day, count() AS n FROM events GROUP BY day;";
    const incremental = yield* reviewed(
      events,
      totals,
      "CREATE MATERIALIZED VIEW daily" + select,
    );
    expect(incremental.at(-1)).toEqual({
      warnings: [],
      backfill: {
        source: "events",
        destination: "totals",
        message:
          "Existing rows are not processed by this view. Review historical coverage before backfilling.",
      },
    });
    const refreshed = yield* reviewed(
      events,
      totals,
      "CREATE MATERIALIZED VIEW daily REFRESH EVERY 1 DAY APPEND" + select,
    );
    expect(refreshed.at(-1)?.backfill).toBeUndefined();
    expect(refreshed.at(-1)?.warnings).toEqual([
      "ClickHouse runs this query as soon as it creates the view, and adds the rows to its table. Write EMPTY before AS to wait for the schedule.",
    ]);
  }),
);
