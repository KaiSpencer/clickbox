import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createProject, dev, requests, spawn, sql } from "./dev-project.ts";
import { cli } from "./fixtures.ts";

const columns = "(id UInt64, name String) ENGINE = MergeTree ORDER BY id";

test("loads every kind of seed file for a new database only", async () => {
  const project = await createProject({
    a: "CREATE TABLE generated " + columns,
    b: "CREATE TABLE written " + columns,
    c: "CREATE TABLE comma " + columns,
    d: "CREATE TABLE lines " + columns,
    e: "CREATE TABLE packed " + columns,
    f: "CREATE TABLE totals (n UInt64) ENGINE = SummingMergeTree ORDER BY tuple()",
    h: "CREATE TABLE words (v String) ENGINE = MergeTree ORDER BY v",
    j: "CREATE TABLE inline (v String) ENGINE = MergeTree ORDER BY v",
    i: "CREATE TABLE raw (v String) ENGINE = MergeTree ORDER BY v",
    g: "CREATE MATERIALIZED VIEW counts TO totals AS SELECT count() AS n FROM generated",
  });
  await mkdir(join(project.root, "seed"));
  const seed = (name: string, data: string | Buffer) =>
    writeFile(join(project.root, "seed", name), data);
  await seed(
    "generated.sql",
    "SELECT number, 'x' FROM numbers({offset:UInt64}, {size:UInt64});\n",
  );
  await seed(
    "02_written.sql",
    "-- Two people\nINSERT INTO written VALUES (1, 'a;b'), (2, 'c');\n",
  );
  await seed("comma.csv", '1,"a,b"\n2,c\n3,d\n');
  await seed("lines.jsonl", '{"id":1,"name":"a"}\n{"id":2,"name":"b"}\n');
  // Neither the first row of text nor what looks like a parameter is special.
  await seed("words.csv", "v\nhello\n");
  await seed("inline.sql", "INSERT INTO inline FORMAT CSV\nv\nhello\n");
  await seed(
    "raw.sql",
    "INSERT INTO raw FORMAT TSV\n{offset:UInt64}, {size:UInt64}\n",
  );
  const counts = (...names: string[]) =>
    names.map((name) => "SELECT count(), uniqExact(id) FROM " + name);
  const first = await dev(
    project,
    ...sql(
      ...counts("generated", "written", "comma", "lines"),
      "SELECT sum(n) FROM totals",
      "SELECT name FROM comma WHERE id = 1",
      "SELECT v FROM words ORDER BY v",
      "SELECT v FROM raw",
      "SELECT v FROM inline ORDER BY v",
      "INSERT INTO lines VALUES (3, 'mine')",
    ),
  );
  expect(first, first.stderr).toMatchObject({
    code: 0,
    stdout:
      "1000\t1000\n2\t2\n3\t3\n2\t2\n1000\na,b\nhello\nv\n{offset:UInt64}, {size:UInt64}\nhello\nv\n",
  });
  expect(first.stderr).toContain(
    "Created 10 objects · seeded written (2 rows), comma (3 rows), generated (1,000 rows), inline (2 rows), lines (2 rows), raw (1 row), words (2 rows)",
  );

  // A later run keeps what is there. Take a Parquet file from the server.
  const child = spawn(
    process.execPath,
    [
      cli,
      "dev",
      ...sql("SELECT id, name FROM lines ORDER BY id FORMAT Parquet").map(
        (part) => part.replace("response.text()", "response.bytes()"),
      ),
    ],
    { cwd: project.root, stdio: ["ignore", "pipe", "pipe"] },
  );
  const parts: Buffer[] = [];
  child.stdout.on("data", (part) => parts.push(part));
  expect(await new Promise((resolve) => child.once("close", resolve))).toBe(0);
  await seed("packed.parquet", Buffer.concat(parts));

  const reset = await dev(
    project,
    "--reset",
    ...sql(...counts("lines", "packed")),
  );
  expect(reset, reset.stderr).toMatchObject({
    code: 0,
    stdout: "2\t2\n3\t3\n",
  });
  expect(requests).toBe(0);
}, 180_000);

test("a seed file that fails needs a reset, and a wrong name deletes nothing", async () => {
  const project = await createProject({
    events: "CREATE TABLE events " + columns,
  });
  await mkdir(join(project.root, "seed"));
  const file = join(project.root, "seed/events.csv");
  await writeFile(file, "1,a\nnope,b\n");
  const failed = await dev(project, ...sql("SELECT 1"));
  expect(failed).toMatchObject({ code: 1, stdout: "" });
  expect(failed.stderr).toContain("seed/events.csv: ");
  expect(failed.stderr).toContain("The database is incomplete.");
  await writeFile(file, "1,a\n2,b\n");
  expect(await dev(project, ...sql("SELECT 1"))).toMatchObject({
    code: 1,
    stdout: "",
  });
  const count = sql("SELECT count() FROM events");
  expect(await dev(project, "--reset", ...count)).toMatchObject({
    code: 0,
    stdout: "2\n",
  });

  await writeFile(join(project.root, "seed/evnets.csv"), "1,a\n");
  const refused = await dev(project, "--reset", ...count);
  expect(refused).toMatchObject({ code: 1, stdout: "" });
  expect(refused.stderr).toContain(
    "There is no table evnets in the saved definitions.",
  );
  expect(await dev(project, ...count)).toMatchObject({
    code: 0,
    stdout: "2\n",
  });
}, 180_000);
