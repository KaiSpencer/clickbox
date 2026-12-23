import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import {
  createProject,
  dev,
  requests,
  sql,
  start,
  until,
} from "./dev-project.ts";

const events =
  "CREATE TABLE events (id UInt64, name String) ENGINE = MergeTree ORDER BY id";
const rows = "SELECT id, name FROM events ORDER BY id";

test("a project with only migrations", async () => {
  const project = await createProject({});
  await rm(join(project.root, "schema"), { recursive: true });
  const write = async (name: string, text: string) => {
    const file = join(project.root, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
  };
  // A table that only this database has.
  const mine = "CREATE TABLE mine (id UInt64) ENGINE = MergeTree ORDER BY id";
  const first = "migrations/20260101000000_events/migration.sql";
  const second = "migrations/20260102000000_totals/migration.sql";
  const third = "migrations/20260103000000_drop/migration.sql";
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
  await said("INSERT INTO events VALUES (2, 'known')");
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
  const all = "1\tseeded\n2\tknown\n3\tlater\n";
  const kept = await dev(
    project,
    ...sql(rows, "SELECT id FROM totals ORDER BY id", "SELECT id FROM mine"),
  );
  expect(kept, kept.stderr).toMatchObject({
    code: 0,
    stdout: all + "3\n7\n",
  });

  // The user made this table, so a migration must not take it over.
  const fourth = "migrations/20260104000000_mine/migration.sql";
  await write(fourth, mine.replace("TABLE", "TABLE IF NOT EXISTS") + ";\n");
  const taken = await dev(project, ...sql(rows));
  expect(taken).toMatchObject({ code: 1, stdout: "" });
  expect(taken.stderr).toContain("mine: this already exists here");
  await rm(join(project.root, dirname(fourth)), { recursive: true });

  // An INSERT decided which rows there are, so schema/ cannot take over.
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

  // A new default must not change a type that the user gave the column.
  const type = "SELECT toTypeName(name) FROM events LIMIT 1";
  const modify = (to: string) => "ALTER TABLE events MODIFY COLUMN name " + to;
  await dev(project, ...sql(modify("LowCardinality(String)")));
  const fifth = "migrations/20260105000000_default/migration.sql";
  const standard = modify("String DEFAULT 'none'") + ";\n";
  await write(fifth, standard);
  const typed = await dev(project, ...sql(type));
  expect(typed).toMatchObject({ code: 1, stdout: "" });
  expect(typed.stderr).toContain(
    "events.name: this has the type LowCardinality(String) here",
  );
  // Once the type is back, the default is applied.
  await rm(join(project.root, dirname(fifth)), { recursive: true });
  await dev(project, ...sql(modify("String")));
  await write(fifth, standard);
  const applied = await dev(
    project,
    ...sql(type, "SELECT count() FROM events"),
  );
  expect(applied, applied.stderr).toMatchObject({
    code: 0,
    stdout: "String\n3\n",
  });
  expect(requests).toBe(0);
}, 180_000);
