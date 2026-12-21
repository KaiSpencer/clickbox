import { parseSql } from "@clickbox/core/parser";
import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { reads } from "./deploy.ts";

// Definitions as system.tables renders them. Each row lists the object's
// own database, then the app.<table> names it reads and one it does not.
it.effect.each([
  [
    "a view with qualified names",
    "CREATE VIEW reports.v (`id` UInt32) AS SELECT id FROM app.events",
    "reports",
    ["events"],
  ],
  [
    "a view with names in its own database",
    "CREATE VIEW v AS SELECT id FROM events",
    "app",
    ["events"],
  ],
  [
    "a view whose unqualified name belongs to another database",
    "CREATE VIEW v AS SELECT id FROM events",
    "reports",
    [],
  ],
  [
    "a view with a join and a subquery",
    "CREATE VIEW app.v AS SELECT a.id FROM app.archive AS a INNER JOIN (SELECT id FROM app.events) AS b USING (id)",
    "app",
    ["archive", "events"],
  ],
  [
    "a Buffer table",
    "CREATE TABLE app.b (`id` UInt32) ENGINE = Buffer('app', 'events', 16, 10, 100, 10000, 1000000, 10000000, 100000000)",
    "app",
    ["events"],
  ],
  [
    "a Buffer table for the current database",
    "CREATE TABLE reports.b (`id` UInt32) ENGINE = Buffer('', 'events', 16, 10, 100, 10000, 1000000, 10000000, 100000000)",
    "reports",
    ["events"],
  ],
  [
    "a Buffer table with a dynamic database",
    "CREATE TABLE reports.b (id UInt32) ENGINE = Buffer(currentDatabase(), events, 16, 10, 100, 10000, 1000000, 10000000, 100000000)",
    "reports",
    ["events"],
  ],
  [
    "a Merge table with a dynamic database",
    "CREATE TABLE reports.m (id UInt32) ENGINE = Merge(currentDatabase(), '^events$')",
    "reports",
    ["events"],
  ],
  [
    "a Buffer table over another database",
    "CREATE TABLE app.b (`id` UInt32) ENGINE = Buffer('reports', 'events', 16, 10, 100, 10000, 1000000, 10000000, 100000000)",
    "app",
    [],
  ],
  [
    "a Distributed table",
    "CREATE TABLE app.d (`id` UInt32) ENGINE = Distributed('main', 'app', 'events', rand())",
    "app",
    ["events"],
  ],
  [
    "a Distributed table over another database",
    "CREATE TABLE app.d (`id` UInt32) ENGINE = Distributed('main', 'reports', 'events')",
    "app",
    [],
  ],
  [
    "a Merge table with a table pattern",
    "CREATE TABLE reports.m (`id` UInt32) ENGINE = Merge('app', '^ev')",
    "reports",
    ["events"],
  ],
  [
    "a Merge table with a database pattern",
    "CREATE TABLE reports.m (`id` UInt32) ENGINE = Merge(REGEXP('^a'), '^(events|archive)$')",
    "reports",
    ["archive", "events"],
  ],
  [
    "a Merge table over another database",
    "CREATE TABLE app.m (`id` UInt32) ENGINE = Merge('reports', '^ev')",
    "app",
    [],
  ],
  [
    "an ordinary table",
    "CREATE TABLE app.t (`events` UInt32) ENGINE = MergeTree ORDER BY events",
    "app",
    [],
  ],
] as const)("finds the tables read by %s", ([, sql, home, expected]) =>
  Effect.gen(function* () {
    const ast = yield* parseSql(sql);
    expect(
      ["archive", "events", "other"].filter((table) =>
        reads(ast, home, "app", table),
      ),
    ).toEqual(expected);
  }),
);
