import { parseSql } from "@clickbox/core/parser";
import { expect, it } from "@effect/vitest";
import { Database } from "@clickbox/core";
import { Effect, Layer } from "effect";
import {
  additionBreaks,
  liveDependencies,
  reads,
  dropWarning,
  sameDictionaries,
} from "./deploy.ts";
import { checkReplacingViews, replacingViews } from "./live-views.ts";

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
    "merge() with a table pattern",
    "CREATE VIEW x.v (`id` UInt32) AS SELECT id FROM merge('app', '^ev')",
    "app",
    ["events"],
  ],
  [
    "merge() with a database pattern",
    "CREATE VIEW x.v (`id` UInt32) AS SELECT id FROM merge(REGEXP('^a'), '^(events|archive)$')",
    "reports",
    ["archive", "events"],
  ],
  [
    "merge() over another database",
    "CREATE VIEW x.v (`id` UInt32) AS SELECT id FROM merge('reports', '^ev')",
    "app",
    [],
  ],
  [
    "cluster()",
    "CREATE VIEW x.v (`id` UInt32) AS SELECT id FROM cluster('main', app, events)",
    "reports",
    ["events"],
  ],
  [
    "cluster() over another database",
    "CREATE VIEW x.v (`id` UInt32) AS SELECT id FROM cluster('main', reports, events)",
    "app",
    [],
  ],
  [
    "remote() with a qualified name",
    "CREATE VIEW x.v (`id` UInt32) AS SELECT id FROM remote('127.0.0.1', app.events)",
    "reports",
    ["events"],
  ],
  [
    "remote() around merge()",
    "CREATE VIEW x.v (`id` UInt32) AS SELECT id FROM remote('127.0.0.1', merge('app', '^ev'))",
    "reports",
    ["events"],
  ],
  [
    "view()",
    "CREATE VIEW x.v (`id` UInt32) AS SELECT id FROM view(SELECT id FROM app.events)",
    "reports",
    ["events"],
  ],
  [
    "a function that reads no table",
    "CREATE VIEW x.v (`id` UInt32) AS SELECT id FROM s3('http://127.0.0.1/events', 'CSV')",
    "app",
    [],
  ],
  [
    "merge() with an empty database name",
    "CREATE VIEW app.v (`id` UInt32) AS SELECT id FROM merge('', '^events$')",
    "app",
    ["events"],
  ],
  [
    "merge() with an empty database name, stored in another database",
    "CREATE VIEW reports.v (`id` UInt32) AS SELECT id FROM merge('', '^events$')",
    "reports",
    ["events"],
  ],
  [
    "a Merge table with an empty database name",
    "CREATE TABLE app.m (`id` UInt32) ENGINE = Merge('', '^events$')",
    "app",
    ["events"],
  ],
  [
    "merge() over databases that do not match",
    "CREATE VIEW app.v (`id` UInt32) AS SELECT id FROM merge(REGEXP('^reports$'), '^ev')",
    "app",
    [],
  ],
  [
    "a count with a leading zero",
    "CREATE VIEW app.v (`id` UInt32) AS SELECT id FROM merge('app', '^events{01}$')",
    "app",
    ["archive", "events", "other"],
  ],
  [
    "a class with a hyphen after \\d",
    "CREATE VIEW app.v (`id` UInt32) AS SELECT id FROM merge('app', '^event[\\\\d-a-z]$')",
    "app",
    ["archive", "events", "other"],
  ],
  [
    "a class with a hyphen at the end",
    "CREATE VIEW app.v (`id` UInt32) AS SELECT id FROM merge('app', '^event[a-z0-9_-]$')",
    "app",
    ["events"],
  ],
  [
    "a class that starts with ]",
    "CREATE VIEW app.v (`id` UInt32) AS SELECT id FROM merge('app', '^events[^]]+$')",
    "app",
    ["archive", "events", "other"],
  ],
  [
    "a pattern with groups, classes and counts",
    "CREATE VIEW app.v (`id` UInt32) AS SELECT id FROM merge('app', '^(?:ev|x)[a-z_\\\\d]{2,8}$')",
    "app",
    ["events"],
  ],
  [
    "a pattern that only RE2 understands",
    "CREATE VIEW app.v (`id` UInt32) AS SELECT id FROM merge('app', '^events[[:digit:]]$')",
    "app",
    ["archive", "events", "other"],
  ],
  [
    "a table name behind an alias",
    "CREATE VIEW x.v (`id` UInt32) AS WITH 'events' AS t SELECT id FROM mergeTreeIndex('app', t)",
    "reports",
    ["archive", "events", "other"],
  ],
  [
    "a table name behind the alias of a query",
    "CREATE VIEW x.v (`id` UInt32) AS WITH (SELECT 'events') AS t SELECT id FROM mergeTreeIndex('app', t)",
    "reports",
    ["archive", "events", "other"],
  ],
  [
    "a database name behind an alias",
    "CREATE VIEW x.v (`id` UInt32) AS WITH 'app' AS d SELECT id FROM mergeTreeIndex(d, events)",
    "reports",
    ["events"],
  ],
  [
    "a computed table name",
    "CREATE VIEW x.v (`id` UInt32) AS SELECT id FROM mergeTreeIndex('app', concat('ev', 'ents'))",
    "reports",
    ["archive", "events", "other"],
  ],
  [
    "a table name from a query parameter",
    "CREATE VIEW x.v (`id` UInt32) AS SELECT id FROM mergeTreeIndex('app', {t:String})",
    "reports",
    ["archive", "events", "other"],
  ],
  [
    "a computed name in another database",
    "CREATE VIEW x.v (`id` UInt32) AS SELECT id FROM mergeTreeIndex('reports', concat('ev', 'ents'))",
    "reports",
    [],
  ],
  [
    "remote() with a computed table name",
    "CREATE VIEW x.v (`id` UInt32) AS SELECT id FROM remote('127.0.0.1', 'app', concat('ev', 'ents'))",
    "reports",
    ["archive", "events", "other"],
  ],
  [
    "remote() with an alias",
    "CREATE VIEW x.v (`id` UInt32) AS WITH 'app.events' AS t SELECT id FROM remote('127.0.0.1', t)",
    "reports",
    ["archive", "events", "other"],
  ],
  [
    "merge() with a pattern behind an alias",
    "CREATE VIEW x.v (`id` UInt32) AS WITH '^ev' AS p SELECT id FROM merge('app', p)",
    "reports",
    ["archive", "events", "other"],
  ],
  [
    "merge() with a database pattern behind an alias",
    "CREATE VIEW x.v (`id` UInt32) AS WITH '^app$' AS p SELECT id FROM merge(REGEXP(p), '^events$')",
    "reports",
    ["events"],
  ],
  [
    "remote() with an alias and a user",
    "CREATE VIEW x.v (`id` UInt32) AS WITH 'app.events' AS t SELECT id FROM remote('127.0.0.1', t, 'reader', '')",
    "reports",
    ["archive", "events", "other"],
  ],
  [
    "remote() with a computed qualified name",
    "CREATE VIEW x.v (`id` UInt32) AS SELECT id FROM remote('127.0.0.1', concat('app', '.events'), 'reader', '')",
    "reports",
    ["archive", "events", "other"],
  ],
  [
    "remote() with the current database",
    "CREATE VIEW x.v (`id` UInt32) AS SELECT id FROM remote('127.0.0.1', currentDatabase(), events)",
    "reports",
    ["events"],
  ],
  [
    "remote() with a named collection",
    "CREATE VIEW x.v (`id` UInt32) AS SELECT id FROM remote(saved, table = 'events')",
    "reports",
    ["archive", "events", "other"],
  ],
  [
    "remote() around merge() with a user",
    "CREATE VIEW x.v (`id` UInt32) AS SELECT id FROM remote('127.0.0.1', merge('app', '^ev'), 'reader', '')",
    "reports",
    ["events"],
  ],
  [
    "hasColumnInTable()",
    "CREATE VIEW x.v (`id` UInt32) AS SELECT 1 AS id WHERE hasColumnInTable('app', 'events', 'n')",
    "reports",
    ["events"],
  ],
  [
    "hasColumnInTable() with a host",
    "CREATE VIEW x.v (`id` UInt32) AS SELECT 1 AS id WHERE hasColumnInTable('127.0.0.1', 'reader', '', 'app', 'events', 'n')",
    "reports",
    ["events"],
  ],
  [
    "hasColumnInTable() with a computed name",
    "CREATE VIEW x.v (`id` UInt32) AS SELECT hasColumnInTable(currentDatabase(), concat('ev', 'ents'), 'n') AS id",
    "reports",
    ["archive", "events", "other"],
  ],
  [
    "hasColumnInTable() in another database",
    "CREATE VIEW x.v (`id` UInt32) AS SELECT 1 AS id WHERE hasColumnInTable('reports', 'events', 'n')",
    "reports",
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

it.effect.each([
  // [select, the changed table, breaks]
  [
    "* FROM merge('app', '^events_') UNION ALL SELECT * FROM app.live",
    "events_1",
    true,
  ],
  [
    "* FROM merge('app', '^events_') UNION ALL SELECT * FROM app.live",
    "live",
    true,
  ],
  [
    "* FROM merge('app', '^events_') UNION ALL SELECT * FROM app.live",
    "users",
    false,
  ],
  [
    "* FROM view(SELECT * FROM app.events_1) UNION ALL SELECT * FROM app.live",
    "events_1",
    true,
  ],
  [
    "* FROM cluster('c', app, events_1) UNION ALL SELECT * FROM app.live",
    "events_1",
    true,
  ],
  ["id FROM merge('app', '^events_')", "events_1", false],
  ["id, region FROM merge('app', '^events_')", "events_1", true],
] as const)("checks SELECT %s when %s gets a column", ([sql, table, breaks]) =>
  Effect.gen(function* () {
    const ast = yield* parseSql("CREATE VIEW app.v AS SELECT " + sql);
    expect(!!additionBreaks(ast, "app", "app", table, ["region"])).toBe(breaks);
  }),
);

it.effect("does not rely on JavaScript patterns for other alphabets", () =>
  Effect.gen(function* () {
    const ast = yield* parseSql(
      "CREATE VIEW x.v AS SELECT id FROM merge(REGEXP('^app.$'), '^events$')",
    );
    expect(reads(ast, "x", "app😀", "events")).toBe(true);
    expect(reads(ast, "x", "app12", "events")).toBe(false);
  }),
);

const step = (kind: "dropColumn" | "addColumn" | "modifyQuery", sql: string) =>
  ({ kind, target: "t", column: "n", path: "m", digest: "", sql }) as never;
const drop = step("dropColumn", "ALTER TABLE t DROP COLUMN n");
const reader = (engine: string, sql: string) => ({
  db: "other",
  local: "app",
  name: "o",
  engine,
  sql,
  uuid: "",
  sources: [["app", "t"]],
});
// Gives an empty definition for the first reads of one kind of object.
const creating = (
  engine: "MaterializedView" | "View",
  hidden: number,
  sql: string,
) => {
  let reads = 0;
  return Layer.succeed(Database)({
    rows: (query: string) =>
      Effect.sync(() =>
        query.includes(engine === "View" ? "'Buffer'" : "'MaterializedView'")
          ? [reader(engine, reads++ < hidden ? "" : sql)]
          : [],
      ),
    command: () => Effect.die("Unexpected write"),
    append: () => Effect.die("Unexpected write"),
  });
};
const materialized = "CREATE MATERIALIZED VIEW other.o TO other.d AS SELECT id";
it.live.each<
  readonly [
    string,
    never,
    "MaterializedView" | "View",
    number,
    string,
    string | undefined,
  ]
>([
  [
    "a view that is being created",
    drop,
    "MaterializedView",
    2,
    materialized + " FROM other.s",
    undefined,
  ],
  [
    "a view that is being created and reads the table",
    drop,
    "MaterializedView",
    2,
    materialized + " FROM app.t",
    "Live dependency from other.o reads t",
  ],
  [
    "an ordinary view that is being created and reads the table",
    drop,
    "View",
    2,
    "CREATE VIEW other.o AS SELECT n FROM app.t",
    "Live dependency from other.o reads t",
  ],
  [
    "a view that is being created when a query changes",
    step("modifyQuery", "ALTER TABLE t MODIFY QUERY SELECT 1"),
    "MaterializedView",
    2,
    materialized + " FROM other.s",
    undefined,
  ],
  ["a hidden view", drop, "MaterializedView", 99, "", "grant SHOW on it"],
  ["a hidden ordinary view", drop, "View", 99, "", "other.o: Cannot read"],
  [
    "a hidden view when a column is added",
    step("addColumn", "ALTER TABLE t ADD COLUMN n UInt8"),
    "MaterializedView",
    99,
    "",
    "other.o: Cannot read",
  ],
  [
    "a hidden view when a query changes",
    step("modifyQuery", "ALTER TABLE t MODIFY QUERY SELECT 1"),
    "MaterializedView",
    99,
    "",
    "other.o: Cannot read",
  ],
])("live dependencies with %s", ([, change, engine, hidden, sql, reason]) =>
  Effect.gen(function* () {
    const checked = liveDependencies([change], []).pipe(
      Effect.provide(creating(engine, hidden, sql)),
    );
    if (!reason) return yield* checked;
    expect(String(yield* Effect.flip(checked))).toContain(reason);
  }),
);

const older = ["MaterializedView", "View", "Buffer", "Distributed", "Merge"];
// One table of another database that stores its own rows.
it.live.each<readonly [string, string, string | undefined, string?]>([
  [
    "an unreadable definition that names the table",
    "CREATE TABLE NEW SYNTAX app.t",
    "Cannot tell whether",
  ],
  [
    "an unreadable definition that does not",
    "CREATE TABLE NEW SYNTAX app.tt IN",
    undefined,
  ],
  ["a definition that cannot be seen", "", "other.o: Cannot read"],
  [
    "a dictionary that uses a named collection",
    "CREATE DICTIONARY other.o (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(NAME c TABLE 'x')) LAYOUT(FLAT()) LIFETIME(0)",
    "Cannot tell whether",
    "Dictionary",
  ],
  [
    "an engine that Clickbox does not know",
    "CREATE TABLE other.o (id UInt32) ENGINE = Unknown(x)",
    "Cannot tell whether",
    "Unknown",
  ],
  [
    "an alias with the database in one name",
    "CREATE TABLE other.o (id UInt32) ENGINE = Alias('app.t')",
    "other.o uses t",
    "Alias",
  ],
  [
    "an alias with a database and a table",
    "CREATE TABLE other.o (id UInt32) ENGINE = Alias('app', 't')",
    "other.o uses t",
    "Alias",
  ],
  [
    "an alias with a table of its own database",
    "CREATE TABLE other.o (id UInt32) ENGINE = Alias('t')",
    undefined,
    "Alias",
  ],
  [
    "an alias with a table of another database in one name",
    "CREATE TABLE other.o (id UInt32) ENGINE = Alias('other.t')",
    undefined,
    "Alias",
  ],
  [
    "an alias with a table of another database",
    "CREATE TABLE other.o (id UInt32) ENGINE = Alias('other', 't')",
    undefined,
    "Alias",
  ],
  [
    "an alias with a table whose name has a dot",
    "CREATE TABLE other.o (id UInt32) ENGINE = Alias('app', 'app.t')",
    undefined,
    "Alias",
  ],
  [
    "an alias with two dots in one name",
    "CREATE TABLE other.o (id UInt32) ENGINE = Alias('a.app.t')",
    "Cannot tell whether",
    "Alias",
  ],
  [
    "an alias with an empty database",
    "CREATE TABLE other.o (id UInt32) ENGINE = Alias('', 't')",
    "Cannot tell whether",
    "Alias",
  ],
  [
    "an alias with two dots and another table",
    "CREATE TABLE other.o (id UInt32) ENGINE = Alias('a.app.x')",
    undefined,
    "Alias",
  ],
  [
    "an alias with an empty database and another table",
    "CREATE TABLE other.o (id UInt32) ENGINE = Alias('', 'x')",
    undefined,
    "Alias",
  ],
  [
    "an alias with three names",
    "CREATE TABLE other.o (id UInt32) ENGINE = Alias('x', 'app', 't')",
    "Cannot tell whether",
    "Alias",
  ],
  [
    "an alias with an expression",
    "CREATE TABLE other.o (id UInt32) ENGINE = Alias(concat('app.', 't'))",
    "Cannot tell whether",
    "Alias",
  ],
  [
    "a table from an unknown function",
    "CREATE TABLE other.o (id UInt32) AS newFunction('app', 'x')",
    "Cannot tell whether",
    "Proxy",
  ],
  [
    "a view with an unknown function",
    "CREATE VIEW other.o (id UInt32) AS SELECT id FROM newFunction('SELECT 1')",
    "Cannot tell whether",
    "View",
  ],
  [
    "a view of a view with parameters",
    "CREATE VIEW other.o (id UInt32) AS SELECT id FROM other.v(a = 1, b = 't')",
    undefined,
    "View",
  ],
  [
    "a view with a function that makes rows",
    "CREATE VIEW other.o (number UInt64) AS SELECT number FROM numbers(3)",
    undefined,
    "View",
  ],
  [
    "a Merge table without its arguments",
    "CREATE TABLE other.o (id UInt32) ENGINE = Merge",
    "Cannot tell whether",
    "Merge",
  ],
  [
    "a materialized view that writes to it",
    "CREATE MATERIALIZED VIEW other.o TO app.t (id UInt32) AS SELECT id FROM other.x",
    "swap: other.o uses t",
    "MaterializedView",
  ],
  [
    "a materialized view with its own table",
    "CREATE MATERIALIZED VIEW other.o (id UInt32) ENGINE = MergeTree ORDER BY id AS SELECT id FROM other.x",
    undefined,
    "MaterializedView",
  ],
  [
    "a materialized view with an unknown destination",
    "CREATE MATERIALIZED VIEW other.o TO {x:Identifier} (id UInt32) AS SELECT id FROM other.x",
    "Cannot tell whether",
    "MaterializedView",
  ],
  [
    "a dictionary with an unknown source",
    "CREATE DICTIONARY other.o (id UInt64) PRIMARY KEY id SOURCE(NEWSOURCE(TABLE 'x')) LAYOUT(FLAT()) LIFETIME(0)",
    "Cannot tell whether",
    "Dictionary",
  ],
  [
    "a dictionary that reads another system",
    "CREATE DICTIONARY other.o (id UInt64) PRIMARY KEY id SOURCE(MYSQL(TABLE 'x')) LAYOUT(FLAT()) LIFETIME(0)",
    undefined,
    "Dictionary",
  ],
  [
    "a dictionary whose WHERE finds it by pattern",
    "CREATE DICTIONARY other.o (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'x' DB 'other' WHERE 'id IN (SELECT id FROM merge(\\'app\\', \\'^.$\\'))')) LAYOUT(FLAT()) LIFETIME(0)",
    "other.o uses t",
    "Dictionary",
  ],
  [
    "a dictionary whose WHERE cannot be read",
    "CREATE DICTIONARY other.o (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'x' DB 'other' WHERE 'id NEW SYNTAX')) LAYOUT(FLAT()) LIFETIME(0)",
    "Cannot tell whether",
    "Dictionary",
  ],
  [
    "a dictionary with another WHERE",
    "CREATE DICTIONARY other.o (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'x' DB 'other' WHERE 'id > 1')) LAYOUT(FLAT()) LIFETIME(0)",
    undefined,
    "Dictionary",
  ],
  [
    "a dictionary whose invalidate query finds it by pattern",
    "CREATE DICTIONARY other.o (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'x' DB 'other' INVALIDATE_QUERY 'SELECT count() FROM merge(\\'app\\', \\'^.$\\')')) LAYOUT(FLAT()) LIFETIME(0)",
    "other.o uses t",
    "Dictionary",
  ],
  [
    "a dictionary whose query has an unknown function",
    "CREATE DICTIONARY other.o (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(QUERY 'SELECT id FROM newFunction(1)')) LAYOUT(FLAT()) LIFETIME(0)",
    "Cannot tell whether",
    "Dictionary",
  ],
  [
    "a dictionary of another database without a database",
    "CREATE DICTIONARY other.o (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 't')) LAYOUT(FLAT()) LIFETIME(0)",
    undefined,
    "Dictionary",
  ],
  [
    "a dictionary whose query has a condition",
    "CREATE DICTIONARY other.o (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(QUERY 'SELECT id FROM other.x WHERE {condition}')) LAYOUT(FLAT()) LIFETIME(0)",
    undefined,
    "Dictionary",
  ],
  [
    "a dictionary whose query has a condition and reads the table",
    "CREATE DICTIONARY other.o (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(QUERY 'SELECT id FROM app.t WHERE {condition}')) LAYOUT(FLAT()) LIFETIME(0)",
    "other.o uses t",
    "Dictionary",
  ],
  [
    "a table that reads a dictionary",
    "CREATE TABLE other.o (id UInt64) ENGINE = Dictionary('other.t')",
    undefined,
    "Dictionary",
  ],
  [
    "a dictionary without a source",
    "CREATE DICTIONARY other.o (id UInt64) PRIMARY KEY id LAYOUT(FLAT()) LIFETIME(0)",
    "Cannot tell whether",
    "Dictionary",
  ],
  [
    "a window view of the table",
    "CREATE WINDOW VIEW other.o (c UInt64) ENGINE = Memory AS SELECT count(id) AS c FROM app.t GROUP BY tumble(ts, toIntervalDay('1')) AS w",
    "other.o uses t",
    "WindowView",
  ],
  [
    "a window view that writes to the quoted table",
    "CREATE WINDOW VIEW other.o TO `app`.`t` (c UInt64) AS SELECT count(id) AS c FROM other.x GROUP BY tumble(ts, toIntervalDay('1')) AS w",
    "other.o uses t",
    "WindowView",
  ],
  [
    "a window view with the name of the table in a text and a column",
    "CREATE WINDOW VIEW other.o (c UInt64) ENGINE = Memory AS SELECT countIf(NOT app.t = 'FROM app.t') AS c FROM other.x GROUP BY tumble(ts, toIntervalDay('1')) AS w",
    "Cannot tell whether",
    "WindowView",
  ],
  [
    "a window view of a table with the same name elsewhere",
    "CREATE WINDOW VIEW other.o (c UInt64) ENGINE = Memory AS SELECT count(id) AS c FROM other.t GROUP BY tumble(ts, toIntervalDay('1')) AS w",
    "Cannot tell whether",
    "WindowView",
  ],
  [
    "a table from mergeTreeIndex with a computed name",
    "CREATE TABLE other.o AS mergeTreeIndex('app', concat('sou', 'rce'))",
    "Cannot tell whether",
    "Proxy",
  ],
  [
    "a default that looks for a computed table",
    "CREATE TABLE other.o (id UInt32, y UInt8 DEFAULT hasColumnInTable('app', concat('sou', 'rce'), 'id')) ENGINE = MergeTree ORDER BY id",
    "Cannot tell whether",
  ],
  [
    "a default that asks another server",
    "CREATE TABLE other.o (id UInt32, y UInt8 DEFAULT hasColumnInTable('db2', 'app', 't', 'id')) ENGINE = MergeTree ORDER BY id",
    "Cannot tell whether",
  ],
  [
    // It can also be a column. The server lists it if it is the table.
    "a constraint of the same database with a plain name after IN",
    "CREATE TABLE app.o (id UInt32, CONSTRAINT k CHECK id IN t) ENGINE = MergeTree ORDER BY id",
    "Cannot tell whether app.o",
  ],
  [
    "a table of this server through remote",
    "CREATE TABLE other.o AS remote('localhost:9000', 'app', 't')",
    "other.o uses t",
    "Proxy",
  ],
  [
    "a table of another server",
    "CREATE TABLE other.o AS remote('db2:9000', 'app', 't')",
    "Cannot tell whether",
    "Proxy",
  ],
  [
    "a pattern for tables of another server",
    "CREATE TABLE other.o AS remote('db2', merge('app', '^t$'))",
    "Cannot tell whether",
    "Proxy",
  ],
  [
    "a query on another server",
    "CREATE TABLE other.o AS remote('db2', view(SELECT id FROM app.t))",
    "Cannot tell whether",
    "Proxy",
  ],
  [
    "a table of a cluster",
    "CREATE TABLE other.o AS cluster('c', 'app', 't')",
    "Cannot tell whether",
    "Proxy",
  ],
  [
    "a dictionary with a pattern that JavaScript reads differently",
    "CREATE DICTIONARY other.o (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(QUERY 'SELECT id FROM merge(\\'app\\', \\'^logs[[:digit:]]$\\')')) LAYOUT(FLAT()) LIFETIME(0)",
    "Cannot tell whether",
    "Dictionary",
  ],
  [
    "a dictionary with an unknown function next to a certain use",
    "CREATE DICTIONARY other.o (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(QUERY 'SELECT id FROM merge(\\'app\\', \\'^t$\\')' INVALIDATE_QUERY 'SELECT count() FROM newFunction(1)')) LAYOUT(FLAT()) LIFETIME(0)",
    "other.o uses t",
    "Dictionary",
  ],
  [
    "a dictionary that reads another server",
    "CREATE DICTIONARY other.o (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(HOST 'db2' TABLE 't' DB 'app')) LAYOUT(FLAT()) LIFETIME(0)",
    "Cannot tell whether",
    "Dictionary",
  ],
  [
    "a dictionary that names this server",
    "CREATE DICTIONARY other.o (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(HOST 'localhost' PORT 9000 TABLE 't' DB 'app')) LAYOUT(FLAT()) LIFETIME(0)",
    "other.o uses t",
    "Dictionary",
  ],
  [
    "a dictionary that reads another port",
    "CREATE DICTIONARY other.o (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(HOST 'localhost' PORT 9001 TABLE 't' DB 'app')) LAYOUT(FLAT()) LIFETIME(0)",
    "Cannot tell whether",
    "Dictionary",
  ],
  [
    "a table of a cluster with the name of this server",
    "CREATE TABLE other.o AS cluster('localhost', 'app', 't')",
    "Cannot tell whether",
    "Proxy",
  ],
  [
    "a user and password that look like the table",
    "CREATE TABLE other.o AS remote('localhost', 'other', 'x', 'app', 't')",
    "Cannot tell whether",
    "Proxy",
  ],
  [
    "a dictionary whose WHERE has the table after IN",
    "CREATE DICTIONARY other.o (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'x' DB 'other' WHERE 'id IN app.t')) LAYOUT(FLAT()) LIFETIME(0)",
    "other.o uses t",
    "Dictionary",
  ],
  [
    "a dictionary whose WHERE has a column after IN",
    "CREATE DICTIONARY other.o (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'app' DB 'other' WHERE 'id IN app.t')) LAYOUT(FLAT()) LIFETIME(0)",
    "Cannot tell whether",
    "Dictionary",
  ],
  [
    "a dictionary whose query has a column of an alias after IN",
    "CREATE DICTIONARY other.o (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(QUERY 'SELECT id FROM other.x AS app WHERE id IN app.t')) LAYOUT(FLAT()) LIFETIME(0)",
    "Cannot tell whether",
    "Dictionary",
  ],
  [
    "a dictionary whose query has a column of a table after IN",
    "CREATE DICTIONARY other.o (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(QUERY 'SELECT id FROM other.app WHERE id IN app.t')) LAYOUT(FLAT()) LIFETIME(0)",
    "Cannot tell whether",
    "Dictionary",
  ],
  [
    "a window view with an ARRAY JOIN of a column",
    "CREATE WINDOW VIEW other.o (c UInt64) ENGINE = Memory AS SELECT count() AS c FROM other.x AS app ARRAY JOIN app.t AS item, app.t AS other GROUP BY tumble(ts, toIntervalDay('1')) AS w",
    "Cannot tell whether",
    "WindowView",
  ],
  [
    "a window view with a column after IN",
    "CREATE WINDOW VIEW other.o (c UInt64) ENGINE = Memory AS SELECT count() AS c FROM other.x AS app WHERE id IN app.t GROUP BY tumble(ts, toIntervalDay('1')) AS w",
    "Cannot tell whether",
    "WindowView",
  ],
  [
    "a window view of two tables",
    "CREATE WINDOW VIEW other.o (c UInt64) ENGINE = Memory AS SELECT count() AS c FROM other.x AS a, app.t GROUP BY tumble(ts, toIntervalDay('1')) AS w",
    "other.o uses t",
    "WindowView",
  ],
  [
    "a window view that joins the table",
    "CREATE WINDOW VIEW other.o (c UInt64) ENGINE = Memory AS SELECT count() AS c FROM other.x AS a INNER JOIN app.t AS b ON a.id = b.id GROUP BY tumble(ts, toIntervalDay('1')) AS w",
    "other.o uses t",
    "WindowView",
  ],
  [
    "a dictionary whose query has a column of WITH after IN",
    "CREATE DICTIONARY other.o (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(QUERY 'WITH app AS (SELECT id, [1, 2] AS t FROM other.x) SELECT id FROM app WHERE id IN app.t')) LAYOUT(FLAT()) LIFETIME(0)",
    "Cannot tell whether",
    "Dictionary",
  ],
  [
    "a dictionary whose WHERE has a column with a dot after IN",
    "CREATE DICTIONARY other.o (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'x' DB 'other' WHERE 'id IN `app.t`')) LAYOUT(FLAT()) LIFETIME(0)",
    "Cannot tell whether",
    "Dictionary",
  ],
  [
    "a dictionary whose query reads a table with a dot in its name",
    "CREATE DICTIONARY other.o (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(QUERY 'SELECT id FROM `app.t`')) LAYOUT(FLAT()) LIFETIME(0)",
    "Cannot tell whether",
    "Dictionary",
  ],
  [
    "a dictionary whose WHERE has the table and a column with a dot",
    "CREATE DICTIONARY other.o (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'x' DB 'other' WHERE 'id IN (SELECT id FROM app.t) AND length(`app.t`) > 0')) LAYOUT(FLAT()) LIFETIME(0)",
    "other.o uses t",
    "Dictionary",
  ],
  [
    "a dictionary whose WHERE has the table and a table of another server",
    "CREATE DICTIONARY other.o (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'x' DB 'other' WHERE 'id IN (SELECT id FROM app.t) OR id IN (SELECT id FROM remote(\\'db2\\', app.t))')) LAYOUT(FLAT()) LIFETIME(0)",
    "other.o uses t",
    "Dictionary",
  ],
  [
    "a window view with the table after a subquery",
    "CREATE WINDOW VIEW other.o (c UInt64) ENGINE = Memory AS SELECT count() AS c FROM (SELECT id FROM other.x WHERE id > 0) AS a, app.t GROUP BY tumble(ts, toIntervalDay('1')) AS w",
    "other.o uses t",
    "WindowView",
  ],
  [
    "a window view with a column after a subquery",
    "CREATE WINDOW VIEW other.o (c UInt64) ENGINE = Memory AS SELECT (SELECT max(id) FROM other.y), app.t AS c FROM other.x AS app GROUP BY tumble(ts, toIntervalDay('1')) AS w",
    "Cannot tell whether",
    "WindowView",
  ],
  [
    "a table from loop",
    "CREATE TABLE other.o AS loop('app', 't')",
    "other.o uses t",
    "Proxy",
  ],
  [
    "a table from mergeTreeIndex",
    "CREATE TABLE other.o AS mergeTreeIndex('app', 't')",
    "other.o uses t",
    "Proxy",
  ],
  [
    "a table from merge",
    "CREATE TABLE other.o AS merge('app', '^t$')",
    "other.o uses t",
    "Proxy",
  ],
  [
    "a table from view",
    "CREATE TABLE other.o AS view(SELECT id FROM app.t)",
    "other.o uses t",
    "Proxy",
  ],
  [
    "a constraint with a subquery",
    "CREATE TABLE other.o (id UInt32, CONSTRAINT k CHECK id IN (SELECT id FROM app.t)) ENGINE = MergeTree ORDER BY id",
    "other.o uses t",
    "MergeTree",
  ],
  [
    "a default that looks for a column",
    "CREATE TABLE other.o (id UInt32, y UInt8 DEFAULT hasColumnInTable('app', 't', 'id')) ENGINE = MergeTree ORDER BY id",
    "other.o uses t",
    "MergeTree",
  ],
  [
    "a dictionary whose WHERE has the table and the same name in another query",
    "CREATE DICTIONARY other.o (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'x' DB 'other' WHERE 'id IN app.t AND id IN (SELECT id FROM other.y AS app)')) LAYOUT(FLAT()) LIFETIME(0)",
    "other.o uses t",
    "Dictionary",
  ],
  [
    "a dictionary whose query has a column of an outer alias after IN",
    "CREATE DICTIONARY other.o (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(QUERY 'SELECT id FROM other.x AS app WHERE (SELECT max(id IN app.t) FROM other.y)')) LAYOUT(FLAT()) LIFETIME(0)",
    "Cannot tell whether",
    "Dictionary",
  ],
  [
    // The database is the default one of a user, so only a swap stops.
    "a dictionary with a plain name in its query",
    "CREATE DICTIONARY other.o (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(QUERY 'SELECT id FROM t')) LAYOUT(FLAT()) LIFETIME(0)",
    "swap: other.o uses t",
    "Dictionary",
  ],
])("a swap, rename or drop and %s", ([, sql, reason, engine = "MergeTree"]) =>
  Effect.gen(function* () {
    const check = (kind: string) =>
      liveDependencies(
        [
          {
            kind,
            target: "t",
            to: "u",
            path: "m",
            digest: "",
            sql: "EXCHANGE TABLES t AND u",
          } as never,
        ],
        [],
      ).pipe(
        Effect.provide(
          Layer.succeed(Database)({
            rows: (query: string) =>
              Effect.succeed(
                query.includes("is_temporary") &&
                  // Older checks find these for a rename or drop.
                  !(query.includes("engine NOT IN") && older.includes(engine))
                  ? [
                      {
                        ...reader("View", sql),
                        engine,
                        db: sql.startsWith("CREATE TABLE app.")
                          ? "app"
                          : "other",
                      },
                    ]
                  : [],
              ),
            command: () => Effect.die("Unexpected write"),
            append: () => Effect.die("Unexpected write"),
          }),
        ),
      );
    if (!reason) yield* check("exchangeTables");
    else
      expect(String(yield* Effect.flip(check("exchangeTables")))).toContain(
        reason.replace("swap: ", ""),
      );
    // These stop only for a certain use.
    for (const kind of ["renameTable", "dropTable"])
      if (reason !== "other.o uses t") yield* check(kind);
      else
        expect(String(yield* Effect.flip(check(kind)))).toContain(
          "Live dependency from other.o uses t",
        );
  }),
);

const definitionsOf = (views: Readonly<Record<string, string>>) =>
  Layer.succeed(Database)({
    rows: () =>
      Effect.succeed(
        Object.entries(views).map(([name, sql]) => ({
          db: name.split(".")[0]!,
          local: "app",
          name: name.split(".")[1]!,
          engine: "MaterializedView",
          sql,
        })),
      ),
    command: () => Effect.die("Unexpected write"),
    append: () => Effect.die("Unexpected write"),
  });
const replaces = (name: string, to: string, append = "") =>
  `CREATE MATERIALIZED VIEW ${name} REFRESH EVERY 1 HOUR ${append}TO ${to} (\`id\` UInt32) DEFINER = default SQL SECURITY DEFINER AS SELECT id FROM app.s`;

it.effect.each([
  ["a view that replaces the table", replaces("app.w", "app.t"), "app.w"],
  ["a view in another database", replaces("other.w", "app.t"), "other.w"],
  ["a view that appends", replaces("app.w", "app.t", "APPEND "), undefined],
  ["a table in another database", replaces("app.w", "other.t"), undefined],
  [
    "an incremental view",
    "CREATE MATERIALIZED VIEW app.w TO app.t AS SELECT id AS refresh FROM app.s",
    undefined,
  ],
  [
    "a view that only reads the table",
    replaces("app.w", "app.d").replace("app.s", "app.t"),
    undefined,
  ],
] as const)("finds the table of %s", ([, sql, view]) =>
  Effect.gen(function* () {
    const name = /VIEW (\S+)/.exec(sql)![1]!;
    const found = yield* replacingViews(["t"]).pipe(
      Effect.provide(definitionsOf({ [name]: sql })),
    );
    expect([...found]).toEqual(view ? [["t", view]] : []);
  }),
);
it.effect("refuses a view with REFRESH that it cannot read", () =>
  Effect.gen(function* () {
    const live = definitionsOf({
      "app.w": "CREATE MATERIALIZED VIEW app.w REFRESH NEW SYNTAX TO app.t AS",
    });
    expect(
      String(
        yield* Effect.flip(replacingViews(["t"]).pipe(Effect.provide(live))),
      ),
    ).toContain("Cannot tell whether this view replaces its table");
    // It does not name this table.
    const other = yield* replacingViews(["u"]).pipe(Effect.provide(live));
    expect([...other]).toEqual([]);
  }),
);

const single = (kind: string, sql: string, rest: object = {}) =>
  ({
    path: "m/migration.sql",
    digest: "x",
    kind,
    target: "t",
    sql,
    ...rest,
  }) as never;
const incremental = "CREATE MATERIALIZED VIEW v TO d AS SELECT id FROM s";
const appends = replaces("v", "d", "APPEND ");
const undone = "replaces t on every refresh, which can undo this change";
const unseen = "incremental views such as v do not see the refreshed rows";
it.effect.each([
  [
    "a comment",
    single("modifyComment", "ALTER TABLE t MODIFY COMMENT 'x'"),
    undone,
  ],
  ["an insert", single("insert", "INSERT INTO t VALUES (1)"), undone],
  ["a drop", single("dropTable", "DROP TABLE t"), undone],
  [
    "a rename to the table",
    single("renameTable", "RENAME TABLE a TO t", { target: "a", to: "t" }),
    undone,
  ],
  [
    "a change of another table",
    single("dropTable", "DROP TABLE a", { target: "a" }),
    undefined,
  ],
  [
    "a new view that writes to the table",
    single("view", "CREATE MATERIALIZED VIEW n TO t AS SELECT id FROM s", {
      target: "n",
      destination: "t",
    }),
    "would delete the rows that n writes",
  ],
  [
    "a new incremental view of the table",
    single("view", "CREATE MATERIALIZED VIEW v TO d AS SELECT id FROM t", {
      target: "v",
      destination: "d",
    }),
    unseen,
  ],
  [
    "a new incremental view that joins the table",
    single(
      "view",
      "CREATE MATERIALIZED VIEW n TO d AS SELECT s.id FROM s JOIN t ON s.id = t.id",
      { target: "n", destination: "d" },
    ),
    undefined,
  ],
  [
    "a new scheduled view of the table",
    single("view", replaces("n", "d", "APPEND ").replace("app.s", "t"), {
      target: "n",
      destination: "d",
      refresh: true,
    }),
    undefined,
  ],
  [
    "an incremental view that reads the table from now on",
    single("modifyQuery", "ALTER TABLE v MODIFY QUERY SELECT id FROM t", {
      target: "v",
    }),
    unseen,
    incremental,
  ],
  [
    "a scheduled view that reads the table from now on",
    single("modifyQuery", "ALTER TABLE v MODIFY QUERY SELECT id FROM t", {
      target: "v",
    }),
    undefined,
    appends,
  ],
] as const)(
  "a replaced table and %s",
  ([, change, reason, sql = incremental]) =>
    Effect.gen(function* () {
      const checked = checkReplacingViews(
        [change],
        [{ name: "v", engine: "MaterializedView", sql }],
      ).pipe(
        Effect.provide(definitionsOf({ "app.w": replaces("app.w", "app.t") })),
      );
      if (!reason) return yield* checked;
      const error = String(yield* Effect.flip(checked));
      expect(error).toContain("View app.w, which Clickbox does not manage");
      expect(error).toContain(reason);
    }),
);

it.effect("a changed view and an unreadable view that names it", () =>
  checkReplacingViews(
    [
      single("modifyQuery", "ALTER TABLE v MODIFY QUERY SELECT 1", {
        target: "v",
      }),
    ],
    [{ name: "v", engine: "MaterializedView", sql: incremental }],
  ).pipe(
    Effect.provide(
      definitionsOf({
        "app.w": "CREATE MATERIALIZED VIEW app.w REFRESH NEW SYNTAX app.v",
      }),
    ),
  ),
);

// A managed view had the first name of the swap before.
it.effect.each(["EXCHANGE TABLES v AND t", "EXCHANGE TABLES t AND v"])(
  "a replaced table in %s",
  (sql) =>
    Effect.gen(function* () {
      const names = sql.split(" ");
      const change = {
        kind: "exchangeTables",
        path: "x",
        digest: "x",
        sql,
        target: names[2]!,
        to: names[4]!,
      } as const;
      const error = yield* Effect.flip(
        checkReplacingViews(
          [change],
          [{ name: "v", engine: "MaterializedView", sql: incremental }],
        ).pipe(
          Effect.provide(
            definitionsOf({ "app.w": replaces("app.w", "app.t") }),
          ),
        ),
      );
      expect(String(error)).toContain("replaces t on every refresh");
    }),
);

const named = (name: string, uuid = "1") => ({ db: "app", name, uuid });
it.each([
  [[], true, undefined],
  [[named("a")], true, /created these dictionaries: app\.a\. Clickbox did not/],
  [[{ ...named("cfg"), db: "" }], true, /dictionaries: cfg\. /],
  [
    Array.from({ length: 12 }, (_, i) => named("n" + i)),
    true,
    /app\.n9 and 2 more\. .*old values or errors/,
  ],
  [[], false, /may not see every .*there can be dictionaries .*uses d\./],
  [[named("a")], false, /app\.a\. .*there can be more\./],
] as const)(
  "warns about other dictionaries %#",
  (found, complete, expected) => {
    const warning = dropWarning("d", { found: [...found], complete });
    if (expected) expect(warning).toMatch(expected);
    else expect(warning).toBeUndefined();
  },
);

it.effect.each<
  readonly [string, ReturnType<typeof named>[], boolean, RegExp | undefined]
>([
  ["the same ones", [named("a")], true, undefined],
  ["fewer", [], true, undefined],
  ["another one", [named("a"), named("b")], true, /app\.b is new/],
  ["another one with the same name", [named("a", "2")], true, /app\.a is new/],
  ["less access", [named("a")], false, /can see less/],
])("a drop right before the statement with %s", ([, found, complete, reason]) =>
  Effect.gen(function* () {
    const checked = sameDictionaries("m", new Set(), {
      found: [named("a")],
      complete: true,
    }).pipe(
      Effect.provide(
        Layer.succeed(Database)({
          rows: (query: string) =>
            Effect.succeed(
              query.startsWith("CHECK GRANT")
                ? [{ result: complete || query.includes("system.") ? 1 : 0 }]
                : query.includes("FROM system.dictionaries")
                  ? []
                  : found,
            ),
          command: () => Effect.die("Unexpected write"),
          append: () => Effect.die("Unexpected write"),
        }),
      ),
    );
    if (!reason) return yield* checked;
    expect(String(yield* Effect.flip(checked))).toMatch(reason);
  }),
);
