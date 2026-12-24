import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { inPlaceChanges } from "../src/desired.ts";

const events = (
  columns = "id UInt64, name String",
  rest = "ENGINE = MergeTree ORDER BY id",
) => `CREATE TABLE events (${columns}) ${rest};`;
const totals =
  "CREATE TABLE totals (n UInt64) ENGINE = SummingMergeTree ORDER BY tuple();";
const counts = (query = "SELECT count() AS n FROM events", clauses = "") =>
  `CREATE MATERIALIZED VIEW counts ${clauses} TO totals AS ${query};`;
const plan = (before: string[], after: string[]) => {
  const named = (list: string[]) =>
    list.map((sql, i) => ({ path: "../schema/" + i + ".sql", sql }));
  return inPlaceChanges(named(before), named(after)).pipe(
    Effect.provide(NodeServices.layer),
  );
};

it.live("applies what keeps every row", () =>
  Effect.gen(function* () {
    expect(
      yield* plan(
        [events()],
        [events("id UInt64, name String, city String"), totals],
      ),
    ).toMatchObject({
      safe: true,
      statements: [
        "ALTER TABLE events ADD COLUMN city String;",
        expect.stringContaining("CREATE TABLE totals"),
      ],
      notes: [],
    });
    // Only the text differs.
    expect(yield* plan([events()], ["-- a comment\n" + events()])).toEqual({
      safe: true,
      adds: [],
      modifies: [],
      engines: [],
      statements: [],
      views: [],
      notes: [],
    });
  }),
);

it.live("applies changed bytes that are not UTF-8", () =>
  Effect.gen(function* () {
    const byte = (hex: string) =>
      events(`id UInt64, name String DEFAULT '\\x${hex}'`);
    expect(yield* plan([byte("FF")], [byte("FE")])).toMatchObject({
      safe: true,
      statements: [
        "ALTER TABLE events MODIFY COLUMN name String DEFAULT '\\xFE';\n",
      ],
    });
    expect(yield* plan([byte("FF")], [byte("FF")])).toMatchObject({
      safe: true,
      statements: [],
    });
  }),
);

it.live("a new view runs as written and says what it misses", () =>
  Effect.gen(function* () {
    expect(
      yield* plan([events(), totals], [events(), totals, counts()]),
    ).toEqual({
      safe: true,
      adds: [{ table: "counts" }],
      modifies: [],
      engines: [],
      statements: [counts()],
      views: [],
      notes: ["counts: only rows inserted from now on reach it."],
    });
    // Generation adds EMPTY here, so that a deployment does not start a query.
    const scheduled = counts(undefined, "REFRESH EVERY 1 DAY APPEND");
    expect(
      yield* plan([events(), totals], [events(), totals, scheduled]),
    ).toMatchObject({ safe: true, statements: [scheduled], notes: [] });
    // The table is new too, so the refresh has no rows to delete.
    const replacing = counts(undefined, "REFRESH EVERY 1 DAY");
    expect(
      yield* plan([events()], [events(), totals, replacing]),
    ).toMatchObject({
      safe: true,
      statements: [expect.stringContaining("CREATE TABLE totals"), replacing],
      views: [],
      notes: [],
    });
    expect(
      yield* plan(
        [events(), totals, replacing],
        [
          events(),
          totals,
          counts(
            "SELECT count() * 2 AS n FROM events",
            "REFRESH EVERY 1 SECOND",
          ),
        ],
      ),
    ).toMatchObject({
      safe: true,
      notes: [
        "counts: each refresh deletes all rows in totals, and the next one may now come sooner.",
        expect.stringContaining("new schedule"),
        expect.stringContaining("new query"),
      ],
    });
    const changed = yield* plan(
      [events(), totals, counts()],
      [events(), totals, counts("SELECT count() * 2 AS n FROM events")],
    );
    expect(changed).toMatchObject({
      safe: true,
      statements: [expect.stringContaining("MODIFY QUERY")],
      notes: [expect.stringContaining("Existing results remain unchanged")],
    });
  }),
);

it.live("refuses what loses or rewrites rows, and says why", () =>
  Effect.gen(function* () {
    const reasons = Effect.fnUntraced(function* (
      after: string[],
      before = [events()],
    ) {
      const result = yield* plan(before, after);
      if (result.safe) throw Error(result.statements.join("\n"));
      return result.reasons.join("\n");
    });
    expect(yield* reasons([events("id UInt64")])).toBe(
      "events.name: stored values will be lost.",
    );
    // A possible rename too. Only the user knows whether it is one.
    expect(yield* reasons([events("id UInt64, title String")])).toContain(
      "events.name: stored values will be lost.",
    );
    expect(yield* reasons([totals])).toContain(
      "events: all stored rows will be lost.",
    );
    const order = yield* reasons([
      events(undefined, "ENGINE = MergeTree ORDER BY (id, name)"),
    ]);
    expect(order).toContain("events");
    expect(order).not.toMatch(/rebuild_required|backfill/);
    expect(
      yield* reasons([
        events(undefined, "ENGINE = ReplacingMergeTree ORDER BY id"),
      ]),
    ).toBe("events: engine MergeTree to ReplacingMergeTree.");
    expect(
      yield* reasons(
        [events("id UInt64, n UInt64")],
        [events("id UInt64, n UInt32")],
      ),
    ).toContain("events.n");
    expect(
      yield* reasons(
        [events(), "CREATE TABLE copy (id UInt64) ENGINE = Memory;"],
        [
          events(),
          "CREATE TABLE copy (id UInt64) ENGINE = MergeTree ORDER BY id;",
        ],
      ),
    ).toContain("copy");
    const daily = (t: string) =>
      events("id UInt64, day Date", "ENGINE = MergeTree ORDER BY id" + t);
    expect(
      yield* reasons([daily(" TTL day + INTERVAL 1 DAY")], [daily("")]),
    ).toContain("rows that have expired will be deleted");
    expect(
      yield* reasons([events(), totals], [events(), totals, counts()]),
    ).toBe("counts: the view is no longer defined.");
    const stored =
      "CREATE MATERIALIZED VIEW counts (n UInt64) ENGINE = SummingMergeTree ORDER BY tuple() AS SELECT count() AS n FROM events;";
    expect(yield* reasons([events()], [events(), stored])).toContain(
      "counts: the view keeps its own rows, and all of them will be lost.",
    );
    // A default can hold a key.
    const summing = (columns: string) =>
      events(columns, "ENGINE = SummingMergeTree ORDER BY id");
    const added = yield* reasons(
      [summing("id UInt64, n UInt8, k String DEFAULT 'sentinel'")],
      [summing("id UInt64, n UInt8")],
    );
    expect(added).toContain("ADD COLUMN k String DEFAULT '…'");
    expect(added).not.toContain("sentinel");
    // Nothing here may promise that results stay, because a reset deletes them.
    expect(
      yield* reasons(
        [
          events("id UInt64"),
          totals,
          counts("SELECT count() * 2 AS n FROM events"),
        ],
        [events(), totals, counts()],
      ),
    ).toBe("events.name: stored values will be lost.");
    expect(
      yield* reasons(
        [events(), totals, counts(undefined, "REFRESH EVERY 1 DAY APPEND")],
        [events(), totals, counts()],
      ),
    ).toBe("counts: the view cannot change in place.");
    // A migration would let this view wait. A reset runs it at once.
    expect(
      yield* reasons(
        [
          events("id UInt64"),
          totals,
          counts(undefined, "REFRESH EVERY 1 DAY APPEND"),
        ],
        [events(), totals],
      ),
    ).toBe("events.name: stored values will be lost.");
    expect(
      yield* reasons(
        [events("id UInt64, n UInt64")],
        [events("id UInt64, n UInt32")],
      ),
    ).toContain("UInt32 → UInt64");
    // A view that replaces an existing table deletes the rows in it.
    expect(
      yield* reasons(
        [events(), totals, counts(undefined, "REFRESH EVERY 1 DAY")],
        [events(), totals],
      ),
    ).toContain("deletes all rows in totals");
  }),
);

it.live("changes ordinary views in place", () =>
  Effect.gen(function* () {
    const view = "CREATE VIEW names AS SELECT name FROM events;";
    const all = "CREATE VIEW names AS SELECT * FROM events;";
    const wider = events("id UInt64, name String, city String");
    const city = "ALTER TABLE events ADD COLUMN city String;";
    const replaced = (sql: string) =>
      sql.replace("CREATE", "CREATE OR REPLACE");
    for (const [before, after, statements] of [
      [[events()], [events(), view], [view]],
      [[events(), view], [events(), all], [replaced(all)]],
      [[events(), view], [wider, view], [city]],
      [
        [events(), all],
        [wider, all],
        [city, replaced(all)],
      ],
      [[events(), view], [events()], ["DROP VIEW names;"]],
    ] as const)
      expect(yield* plan([...before], [...after])).toMatchObject({
        safe: true,
        statements: statements.map((sql) => expect.stringContaining(sql)),
        // What to look at in the database first.
        views: statements.some((sql) => sql.includes("VIEW")) ? ["names"] : [],
        notes: [],
      });
    // The view does not hide that rows are lost.
    expect(yield* plan([wider, all], [events(), all])).toEqual({
      safe: false,
      reasons: ["events.city: stored values will be lost."],
    });
  }),
);

const expiry = "TTL at + INTERVAL 1 DAY";
it.live.each([
  ["MergeTree", true, true, ""],
  ["ReplacingMergeTree(version)", true, false, ""],
  ["SummingMergeTree", false, false, ""],
  ["AggregatingMergeTree", false, false, ""],
  ["CollapsingMergeTree(sign)", false, false, ""],
  ["VersionedCollapsingMergeTree(sign, version)", false, false, ""],
  // Its merges combine rows, whatever the engine.
  ["MergeTree", false, false, expiry + " GROUP BY id"],
] as const)(
  "needs a reset where a merge could change rows: %j",
  ([engine, column, projection, ttl]) =>
    Effect.gen(function* () {
      const table = (more = "", rest: string = ttl) =>
        events(
          "id UInt64, at DateTime, sign Int8, version UInt8" + more,
          `ENGINE = ${engine} ORDER BY id ${rest} SETTINGS deduplicate_merge_projection_mode = 'rebuild'`,
        );
      const projected = table(", PROJECTION p (SELECT at ORDER BY at)");
      for (const [name, before, after, safe] of [
        ["ADD COLUMN", table(), table(", n UInt64"), column],
        ["ADD PROJECTION", table(), projected, projection],
        ["DROP PROJECTION", projected, table(), projection],
      ] as const)
        expect(yield* plan([before], [after]), name).toMatchObject(
          safe
            ? { safe, statements: [expect.stringContaining(name)] }
            : {
                safe,
                reasons: [
                  expect.stringContaining(
                    `events: this ${name} can change what local rows return after a merge: ALTER TABLE events ${name}`,
                  ),
                ],
              },
        );
      // The table has no rows yet.
      expect(yield* plan([], [projected])).toMatchObject({ safe: true });
      // This deletes nothing, while a reset would delete every row.
      expect(yield* plan([table("", expiry)], [table("", "")])).toMatchObject({
        safe: true,
        statements: [expect.stringContaining("REMOVE TTL")],
        notes: ["events: its rows no longer expire."],
      });
      // The rows of the table still expire.
      const values = (rule: string) =>
        table(", note String" + rule, expiry + " + INTERVAL 9 DAY");
      expect(yield* plan([values(" " + expiry)], [values("")])).toMatchObject({
        safe: true,
        notes: ["events.note: its values no longer expire."],
      });
    }),
  30_000,
);
