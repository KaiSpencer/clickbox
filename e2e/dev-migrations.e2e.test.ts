import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import {
  connect,
  createProject,
  dev,
  requests,
  sql,
  start,
  until,
} from "./dev-project.ts";
import { cli } from "./fixtures.ts";

const events =
  "CREATE TABLE events (id UInt64, name String) ENGINE = MergeTree ORDER BY id";
const rows = "SELECT id, name FROM events ORDER BY id";

/** A project without schema/, and how to write a file in it. */
async function onlyMigrations() {
  const project = await createProject({});
  await rm(join(project.root, "schema"), { recursive: true });
  const write = async (name: string, text: string) => {
    const file = join(project.root, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
  };
  return { project, write };
}
// A table that only this database has.
const mine = "CREATE TABLE mine (id UInt64) ENGINE = MergeTree ORDER BY id";
const first = "migrations/20260101000000_events/migration.sql";
const second = "migrations/20260102000000_totals/migration.sql";
const third = "migrations/20260103000000_third/migration.sql";

test("new statements in a project with only migrations", async () => {
  const { project, write } = await onlyMigrations();
  await write(first, "-- events\n" + events + ";\n");
  await write("seed/events.csv", '1,"seeded"\n');
  await write("queries/names.sql", "SELECT name FROM events\n");

  const created = await dev(project, ...sql(rows));
  expect(created, created.stderr).toMatchObject({
    code: 0,
    stdout: "1\tseeded\n",
  });
  expect(created.stderr).toContain("Using the definitions in migrations/");
  expect(created.stderr).toContain("Created 1 object · seeded events (1 row)");

  await dev(project, ...sql(mine, "INSERT INTO mine VALUES (7)"));

  // Another statement in the same file, and a new migration, during a session.
  const session = start(project);
  const said = (text: string) =>
    until(text, () => session.output.stderr.includes(text));
  await said("Listening on");
  await write(
    first,
    "-- events\n" + events + ";\nINSERT INTO events VALUES (2, 'known');\n",
  );
  // A value can be a key, so none is shown.
  await said("INSERT INTO events VALUES (2, '…')");
  // Only the new migration has the table that this query reads.
  await write("queries/totals.sql", "SELECT id FROM totals\n");
  await write(
    second,
    `CREATE TABLE totals (id UInt64) ENGINE = MergeTree ORDER BY id;
CREATE MATERIALIZED VIEW copies TO totals AS SELECT id FROM events;
DROP TABLE IF EXISTS mine;
INSERT INTO events VALUES (3, 'later');
`,
  );
  await write(
    "migrations/20260102000000_totals/requires.json",
    '{"backfill":"job"}',
  );
  await said("20260102000000_totals: its backfill job does not run here");
  await said("copies: only rows inserted from now on reach it.");
  await said("not run, because no migration before it creates this");
  await said("Checked 2 queries against migrations/ · no errors");
  await write(
    third,
    "ALTER TABLE events DROP COLUMN name;\nALTER TABLE events ADD COLUMN name String;\n",
  );
  await said("this DROP COLUMN can delete, move or rewrite local rows");
  await said("clickbox migrate plan");
  session.child.kill("SIGTERM");
  await session.code;

  const refused = await dev(project, ...sql(rows));
  expect(refused).toMatchObject({ code: 1, stdout: "" });
  expect(refused.stderr).toContain("DROP COLUMN name");
  expect(refused.stderr).toContain("clickbox migrate plan");
  await rm(join(project.root, dirname(third)), { recursive: true });
  const kept = await dev(
    project,
    ...sql(rows, "SELECT id FROM totals ORDER BY id", "SELECT id FROM mine"),
  );
  expect(kept, kept.stderr).toMatchObject({
    code: 0,
    stdout: "1\tseeded\n2\tknown\n3\tlater\n" + "3\n7\n",
  });

  // The user made this table, so a migration must not take it over.
  const fourth = "migrations/20260104000000_mine/migration.sql";
  await write(fourth, mine.replace("TABLE", "TABLE IF NOT EXISTS") + ";\n");
  const taken = await dev(project, ...sql(rows));
  expect(taken).toMatchObject({ code: 1, stdout: "" });
  expect(taken.stderr).toContain("mine: this already exists here");
  expect(requests).toBe(0);
}, 180_000);

test("an edit or a switch to schema/ needs a reset", async () => {
  const { project, write } = await onlyMigrations();
  await write(first, events + ";\nINSERT INTO events VALUES (2, 'known');\n");
  await write(
    second,
    `CREATE TABLE totals (id UInt64) ENGINE = MergeTree ORDER BY id;
CREATE MATERIALIZED VIEW copies TO totals AS SELECT id FROM events;
INSERT INTO events VALUES (3, 'later');
`,
  );
  await write("seed/events.csv", '1,"seeded"\n');
  const all = "1\tseeded\n2\tknown\n3\tlater\n";
  const created = await dev(project, ...sql(rows));
  expect(created, created.stderr).toMatchObject({ code: 0, stdout: all });

  // schema/ cannot take over without a reset.
  await write("schema/events.sql", events + ";\n");
  await write(
    "schema/totals.sql",
    "CREATE TABLE totals (id UInt64) ENGINE = MergeTree ORDER BY id;\n",
  );
  await write(
    "schema/copies.sql",
    "CREATE MATERIALIZED VIEW copies TO totals AS SELECT id FROM events;\n",
  );
  const saved = await dev(project, ...sql(rows));
  expect(saved).toMatchObject({ code: 1, stdout: "" });
  expect(saved.stderr).toContain("Using the definitions in schema/");
  expect(saved.stderr).toContain("but Clickbox now uses schema/");
  await rm(join(project.root, "schema"), { recursive: true });
  const back = await dev(project, ...sql(rows));
  expect(back, back.stderr).toMatchObject({ code: 0, stdout: all });

  // An edit names the statement. Without it, all rows are still there.
  const original = await readFile(join(project.root, second), "utf8");
  await write(second, original.replace("id UInt64", "id UInt64, n UInt8"));
  const edited = await dev(project, ...sql(rows));
  expect(edited).toMatchObject({ code: 1, stdout: "" });
  expect(edited.stderr).toContain(
    "20260102000000_totals/migration.sql, statement 1, was edited after it ran here.",
  );
  expect(edited.stderr).toContain("loads seed/ again");
  await write(second, original);
  const undone = await dev(project, ...sql(rows));
  expect(undone, undone.stderr).toMatchObject({ code: 0, stdout: all });

  const reset = await dev(
    project,
    "--reset",
    ...sql(rows, "SELECT id FROM totals ORDER BY id"),
  );
  // The view exists before the seed files load.
  expect(reset, reset.stderr).toMatchObject({
    code: 0,
    stdout: all + "1\n3\n",
  });
  expect(requests).toBe(0);
}, 180_000);

test("a merge must not change rows after a new column", async () => {
  const { project, write } = await onlyMigrations();
  await write(first, events + ";\n");
  // Every value of this table is a key or a text, so merges keep all rows.
  await write(
    second,
    "CREATE TABLE names (id UInt64, name String) ENGINE = SummingMergeTree ORDER BY id;\nINSERT INTO names VALUES (1, 'a'), (2, 'b');\n",
  );
  await write("seed/events.csv", '1,"seeded"\n2,"seeded"\n');
  const names = "SELECT id, name FROM names ORDER BY id";
  const created = await dev(project, ...sql(names));
  expect(created, created.stderr).toMatchObject({
    code: 0,
    stdout: "1\ta\n2\tb\n",
  });
  // In place, both rows would have 0 hits, and the next merge would delete them.
  await write(third, "ALTER TABLE names ADD COLUMN hits UInt64;\n");
  const refused = await dev(project, ...sql(names));
  expect(refused).toMatchObject({ code: 1, stdout: "" });
  expect(refused.stderr).toContain(
    "this ADD COLUMN can change what local rows return after a merge",
  );
  await rm(join(project.root, dirname(third)), { recursive: true });
  const merged = await dev(
    project,
    ...sql("OPTIMIZE TABLE names FINAL", names),
  );
  expect(merged, merged.stderr).toMatchObject({
    code: 0,
    stdout: "1\ta\n2\tb\n",
  });

  // The same goes for a table that the user replaced or changed.
  const swap = "EXCHANGE TABLES events AND other";
  for (const [change, undo, reason] of [
    [
      [
        "CREATE TABLE other (id UInt64, name String) ENGINE = SummingMergeTree ORDER BY id",
        swap,
      ],
      [swap, "DROP TABLE other"],
      "events: this has the engine SummingMergeTree here",
    ],
    [
      [
        "ALTER TABLE events MODIFY TTL toDateTime(id + 4000000000) GROUP BY id SET name = max(name)",
      ],
      ["ALTER TABLE events REMOVE TTL"],
      "events: this has a TTL with GROUP BY here",
    ],
  ] as const) {
    const changed = await dev(project, ...sql(...change));
    expect(changed, changed.stderr).toMatchObject({ code: 0 });
    await write(third, "ALTER TABLE events ADD COLUMN hits UInt64;\n");
    const stopped = await dev(project, ...sql(names));
    expect(stopped).toMatchObject({ code: 1, stdout: "" });
    expect(stopped.stderr).toContain(reason);
    await rm(join(project.root, dirname(third)), { recursive: true });
    const undone = await dev(project, ...sql(...undo));
    expect(undone, undone.stderr).toMatchObject({ code: 0 });
  }

  // Rows from before a column read its default, until a merge stores that. So
  // another default would change some of them.
  const x = "SELECT x FROM events ORDER BY id";
  await write(third, "ALTER TABLE events ADD COLUMN x UInt8 DEFAULT 1;\n");
  const read = await dev(project, ...sql(x));
  expect(read, read.stderr).toMatchObject({ code: 0, stdout: "1\n1\n" });
  const fourth = "migrations/20260104000000_default/migration.sql";
  for (const to of ["x UInt8 DEFAULT 2", "x REMOVE DEFAULT"]) {
    await write(fourth, `ALTER TABLE events MODIFY COLUMN ${to};\n`);
    const changed = await dev(project, ...sql(x));
    expect(changed).toMatchObject({ code: 1, stdout: "" });
    expect(changed.stderr).toContain("can change the values in local rows");
  }
  await rm(join(project.root, dirname(fourth)), { recursive: true });
  const same = await dev(project, ...sql(x));
  expect(same, same.stderr).toMatchObject({ code: 0, stdout: "1\n1\n" });

  // An index that the user made is not taken for a new one.
  const index = "ALTER TABLE events ADD INDEX i id TYPE minmax";
  await dev(project, ...sql(index));
  await write(fourth, index.replace(" i ", " IF NOT EXISTS i ") + ";\n");
  const own = await dev(project, ...sql(x));
  expect(own).toMatchObject({ code: 1, stdout: "" });
  expect(own.stderr).toContain("index events.i: this already exists here");
  expect(requests).toBe(0);
}, 180_000);

const all = "1\tearly\n2\tseeded\n3\tmine\n";
/** A project whose events hold a row of a migration, of the seed and of the user. */
const threeRows = async (more = "") => {
  const { project, write } = await onlyMigrations();
  const migration = (day: number, text: string) =>
    write(`migrations/2026010${day}000000_m${day}/migration.sql`, text);
  await migration(
    1,
    events + ";\nINSERT INTO events VALUES (1, 'early');\n" + more,
  );
  await write("seed/events.csv", '2,"seeded"\n');
  const run = async (stdout: string, ...args: string[]) => {
    const result = await dev(project, ...args);
    expect(result, result.stderr).toMatchObject({ code: 0, stdout });
  };
  await run("", ...sql("INSERT INTO events VALUES (3, 'mine')"));
  return { project, migration, run };
};

test("views and projections at the end", async () => {
  const { migration, run } = await threeRows();
  await migration(
    2,
    `CREATE VIEW names AS SELECT name FROM events;
CREATE OR REPLACE VIEW names AS SELECT id, name FROM events;
CREATE VIEW gone AS SELECT 1 AS x;
DROP VIEW gone;
ALTER TABLE events ADD PROJECTION by_name (SELECT id, name ORDER BY name);
CREATE TABLE extra (id UInt64) ENGINE = MergeTree ORDER BY id;
ALTER TABLE extra ADD COLUMN note String;
`,
  );
  const objects = `SELECT name FROM system.tables WHERE database = currentDatabase() ORDER BY name`;
  const projections =
    "SELECT name FROM system.projections WHERE database = currentDatabase()";
  await run(
    all + "events\nextra\nnames\n" + "by_name\n",
    ...sql("SELECT id, name FROM names ORDER BY id", objects, projections),
  );
  await migration(3, "ALTER TABLE events DROP PROJECTION by_name;\n");
  await run(all, ...sql(rows, projections));
  expect(requests).toBe(0);
}, 180_000);

test("a view of the user survives a migration that drops its own", async () => {
  const { project, migration, run } = await threeRows();
  // ClickHouse lists no columns for one with parameters.
  await run("", ...sql("CREATE VIEW own AS SELECT {x:UInt64} AS id"));
  await migration(
    4,
    "CREATE VIEW IF NOT EXISTS own AS SELECT 1 AS id;\nDROP VIEW own;\n",
  );
  const own = await dev(project, ...sql(rows));
  expect(own).toMatchObject({ code: 1, stdout: "" });
  expect(own.stderr).toContain("own: this already exists here");
  await rm(join(project.root, "migrations/20260104000000_m4"), {
    recursive: true,
  });
  await run("7\n", ...sql("SELECT id FROM own(x=7)", "DROP VIEW own"));
  expect(requests).toBe(0);
}, 180_000);

test("a migration replaces only an ordinary view", async () => {
  const { project, migration, run } = await threeRows(
    "CREATE VIEW names AS SELECT id, name FROM events;\n",
  );
  // A view of the user that took the place of one from a migration holds no
  // rows, so the next change replaces it.
  await run("", ...sql("CREATE OR REPLACE VIEW names AS SELECT 7 AS id"));
  await migration(4, "CREATE OR REPLACE VIEW names AS SELECT * FROM events;\n");
  await run(all, ...sql("SELECT id, name FROM names ORDER BY id"));
  // A table that has the name must survive.
  await run(
    "",
    ...sql(
      "DROP VIEW names",
      "CREATE TABLE names (id UInt64) ENGINE = MergeTree ORDER BY id",
      "INSERT INTO names VALUES (7)",
    ),
  );
  await migration(
    5,
    "CREATE OR REPLACE VIEW names AS SELECT id FROM events;\n",
  );
  const taken = await dev(project, ...sql(rows));
  expect(taken).toMatchObject({ code: 1, stdout: "" });
  expect(taken.stderr).toContain("names: something in the database has this");
  await rm(join(project.root, "migrations/20260105000000_m5"), {
    recursive: true,
  });
  await run("7\n", ...sql("SELECT id FROM names"));
  await migration(5, "DROP VIEW names;\n");
  expect(await dev(project, ...sql(rows))).toMatchObject({ code: 1 });
  await rm(join(project.root, "migrations/20260105000000_m5"), {
    recursive: true,
  });
  // DROP VIEW would also delete a materialized view with its rows.
  await run(
    "7\n",
    ...sql(
      "SELECT id FROM names",
      "DROP TABLE names",
      "CREATE MATERIALIZED VIEW names ENGINE = MergeTree ORDER BY id AS SELECT id FROM events",
      "INSERT INTO names VALUES (8)",
    ),
  );
  await migration(5, "DROP VIEW names;\n");
  expect(await dev(project, ...sql(rows))).toMatchObject({ code: 1 });
  await rm(join(project.root, "migrations/20260105000000_m5"), {
    recursive: true,
  });
  await run("8\n", ...sql("SELECT id FROM names"));
  expect(requests).toBe(0);
}, 180_000);

test("a rebuild runs only from the start", async () => {
  const { project, migration, run } = await threeRows();
  await migration(
    6,
    `CREATE TABLE events_new (id UInt64, name String) ENGINE = MergeTree ORDER BY (name, id);
INSERT INTO events_new (id, name) SELECT id, name FROM events;
EXCHANGE TABLES events AND events_new;
RENAME TABLE events_new TO events_old;
`,
  );
  const refused = await dev(project, ...sql(rows));
  expect(refused).toMatchObject({ code: 1, stdout: "" });
  expect(refused.stderr).toContain("this EXCHANGE TABLES can delete, move");
  // The copy finds the row of the first migration. The seed loads afterwards.
  await run(
    "1\tearly\n2\tseeded\n" + "1\n" + "name, id\n",
    "--reset",
    ...sql(
      rows,
      "SELECT id FROM events_old",
      "SELECT sorting_key FROM system.tables WHERE database = currentDatabase() AND name = 'events'",
    ),
  );
  expect(requests).toBe(0);
}, 180_000);

test("dictionaries are created without their source", async () => {
  const { project, write } = await onlyMigrations();
  const dictionary = (name: string, source: string) =>
    `CREATE DICTIONARY ${name} (id UInt64, name String DEFAULT 'none') PRIMARY KEY id SOURCE(${source}) LAYOUT(HASHED()) LIFETIME(300);\n`;
  await write(
    first,
    `${events};\nINSERT INTO events VALUES (1, 'known');\n` +
      dictionary("here", "CLICKHOUSE(TABLE 'events')") +
      // The local server has no such collection.
      dictionary("elsewhere", "POSTGRESQL(NAME missing TABLE 'users')") +
      dictionary("gone", "CLICKHOUSE(TABLE 'events')"),
  );
  await write(second, "DROP DICTIONARY gone;\n");
  const created = await dev(
    project,
    ...sql(
      rows,
      "SELECT dictGet('here', 'name', toUInt64(1)), dictGet('elsewhere', 'name', toUInt64(1))",
    ),
  );
  expect(created, created.stderr).toMatchObject({
    code: 0,
    stdout: "1\tknown\nnone\tnone\n",
  });
  expect(created.stderr).toContain("Created 3 objects");
  expect(created.stderr).toContain("here: this dictionary is empty here");
  expect(created.stderr).toContain("elsewhere: this dictionary is empty here");
  // One that is only offered with a reset does not exist, so it is not empty.
  await write(third, dictionary("extra", "CLICKHOUSE(TABLE 'events')"));
  const offered = await dev(project, ...sql(rows));
  expect(offered).toMatchObject({ code: 1, stdout: "" });
  expect(offered.stderr).toContain("this CREATE DICTIONARY runs only");
  expect(offered.stderr).not.toContain("is empty here");
  await write(
    third,
    dictionary("here", "CLICKHOUSE(USER 'x' TABLE 'events')").replace(
      "CREATE",
      "CREATE OR REPLACE",
    ),
  );
  const replacing = await dev(project, ...sql(rows));
  expect(replacing).toMatchObject({ code: 1, stdout: "" });
  expect(replacing.stderr).toContain(
    "runs only in a new database: CREATE OR REPLACE DICTIONARY here",
  );
  await rm(join(project.root, dirname(third)), { recursive: true });
  // Only the local server gets the empty source. The history, a new migration
  // and the migration check have the real one.
  const kept = await dev(
    project,
    ...sql(
      "SELECT countSubstrings(statements, 'POSTGRESQL(NAME missing'), countSubstrings(statements, 'NULL()') FROM clickbox_dev.applied ORDER BY position DESC LIMIT 1",
    ),
  );
  expect(kept, kept.stderr).toMatchObject({ code: 0, stdout: "1\t0\n" });
  const before = await readFile(join(project.root, first), "utf8");
  const clickbox = (...args: string[]) =>
    promisify(execFile)(process.execPath, [cli, ...args], {
      cwd: project.root,
    });
  await write("schema/events.sql", events.replace(")", ", y UInt8)") + ";\n");
  const source = "CLICKHOUSE(TABLE 'events')";
  await write("schema/here.sql", dictionary("here", source));
  await write(
    "schema/elsewhere.sql",
    dictionary("elsewhere", "POSTGRESQL(NAME missing TABLE 'users')"),
  );
  await clickbox("migrate", "generate", "y");
  await clickbox("migrate", "check");
  // schema/ creates them empty too, and notices another source.
  const looked = sql("SELECT dictGet('elsewhere', 'name', toUInt64(1))");
  const fromSchema = await dev(project, "--reset", ...looked);
  expect(fromSchema, fromSchema.stderr).toMatchObject({
    code: 0,
    stdout: "none\n",
  });
  expect(fromSchema.stderr).toContain("Using the definitions in schema/");
  expect(fromSchema.stderr).toContain("here: this dictionary is empty here");
  await write("schema/elsewhere.sql", dictionary("elsewhere", source));
  const changed = await dev(project, ...looked);
  expect(changed).toMatchObject({ code: 1, stdout: "" });
  expect(changed.stderr).toContain(
    "elsewhere: this change to a dictionary runs only in a new database",
  );
  await rm(join(project.root, "schema"), { recursive: true });
  const [, , made] = (await readdir(join(project.root, "migrations")))
    .filter((name) => !name.startsWith("."))
    .sort();
  const generated = join(project.root, "migrations", made!);
  const [file] = await readdir(generated);
  const text = await readFile(join(generated, file!), "utf8");
  expect(text).toContain("ADD COLUMN");
  expect(text).not.toMatch(/DICTIONARY|NULL\(/);
  expect(await readFile(join(project.root, first), "utf8")).toBe(before);
  await rm(generated, { recursive: true });
  const again = await dev(project, "--reset", ...sql(rows));
  expect(again, again.stderr).toMatchObject({ code: 0, stdout: "1\tknown\n" });
  // Another change still runs in place.
  await write(third, "ALTER TABLE events ADD COLUMN x UInt8;\n");
  const altered = await dev(project, ...sql("SELECT * FROM events"));
  expect(altered, altered.stderr).toMatchObject({
    code: 0,
    stdout: "1\tknown\t0\n",
  });
  expect(requests).toBe(0);
}, 180_000);

test("ClickHouse refuses a name that somebody took while a change ran", async () => {
  const { project, write } = await onlyMigrations();
  await write(first, events + ";\nCREATE VIEW o AS SELECT id FROM events;\n");
  const session = start(project);
  const said = (text: string) =>
    until(text, () => session.output.stderr.includes(text));
  await said("Listening on");
  const query = await connect(project);
  await query("CREATE TABLE theirs (id UInt64) ENGINE = MergeTree ORDER BY id");
  await query("INSERT INTO theirs VALUES (7)");

  // This view of the user makes every INSERT into events take seconds.
  await query(
    "CREATE MATERIALIZED VIEW slow ENGINE = Memory AS SELECT sleepEachRow(3) AS s FROM events",
  );

  // The user's table takes the name of the view while the INSERT runs.
  await write(
    second,
    `DROP VIEW o;
INSERT INTO events VALUES (1, 'a');
CREATE TABLE IF NOT EXISTS o (id UInt64) ENGINE = MergeTree ORDER BY id;
CREATE MATERIALIZED VIEW r REFRESH EVERY 1 HOUR TO o AS SELECT id FROM events;
`,
  );
  await until(
    "the INSERT",
    async () =>
      (await query(
        "SELECT count() FROM system.processes WHERE query LIKE 'INSERT INTO events%'",
      )) === "1",
  ).catch((error) => {
    throw Error(error.message + " in\n" + session.output.stderr);
  });
  await query("RENAME TABLE theirs TO o");
  await said("The database is incomplete.");
  expect(session.output.stderr).toContain("already exists");
  expect(session.output.stderr).toContain("A reset deletes it too");
  expect(await query("SELECT id FROM o")).toBe("7");
  expect(
    await query(
      "SELECT count() FROM system.tables WHERE database = currentDatabase() AND name = 'r'",
    ),
  ).toBe("0");

  // What the message says keeps the rows, and the definitions then work.
  await query("CREATE DATABASE kept");
  await query("RENAME TABLE o TO kept.o");
  session.child.kill("SIGTERM");
  await session.code;
  const reset = await dev(
    project,
    "--reset",
    ...sql("SELECT id FROM kept.o", rows),
  );
  expect(reset, reset.stderr).toMatchObject({ code: 0, stdout: "7\n1\ta\n" });
  expect(requests).toBe(0);
}, 180_000);

test("an adopted view without a TO table", async () => {
  const view =
    "CREATE MATERIALIZED VIEW counts (name String, n UInt64) ENGINE = SummingMergeTree ORDER BY name AS SELECT name, count() AS n FROM events GROUP BY name";
  const project = await createProject({ events, counts: view });
  const baseline = join(project.root, "migrations/20260101000000_adopt");
  await mkdir(baseline, { recursive: true });
  await writeFile(
    join(baseline, "migration.sql"),
    events + ";\n" + view + ";\n",
  );
  await mkdir(join(project.root, "seed"), { recursive: true });
  await writeFile(join(project.root, "seed/events.csv"), '1,"seeded"\n');
  const counts = sql("SELECT name, n FROM counts");
  const created = await dev(project, ...counts);
  expect(created, created.stderr).toMatchObject({
    code: 0,
    stdout: "seeded\t1\n",
  });
  // A change to its source keeps the rows of both.
  await writeFile(
    join(project.root, "schema/events.sql"),
    events.replace("name String", "name String, extra UInt8") + ";\n",
  );
  const changed = await dev(project, ...counts);
  expect(changed, changed.stderr).toMatchObject({
    code: 0,
    stdout: "seeded\t1\n",
  });
  expect(changed.stderr).not.toMatch(/reset|\.inner/i);
});
