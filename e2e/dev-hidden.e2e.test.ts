import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createProject, dev, sql } from "./dev-project.ts";

const hmac = (key: string, value = "s") =>
  `hex(HMAC('sha256', ${value}, '${key}'))`;
const table = (key: string) =>
  `CREATE TABLE t (id UInt32, s String, h String DEFAULT ${hmac(key)}) ENGINE = ReplicatedMergeTree('/t', 'a') ORDER BY id`;

test("the local database computes with the key from schema/, or dev stops", async () => {
  const project = await createProject({
    t: table("first-key"),
    d: "CREATE TABLE d (id UInt32, h String) ENGINE = MergeTree ORDER BY id",
    v: `CREATE VIEW v AS SELECT id, ${hmac("first-key")} AS h FROM t`,
    m: `CREATE MATERIALIZED VIEW m TO d AS SELECT id, ${hmac("first-key")} AS h FROM t`,
  });
  const insert = "INSERT INTO t (id, s) VALUES (1, 'x')";
  // One for the default, the materialized view and the ordinary view.
  const right = (key: string) =>
    ["t", "d", "v"]
      .map(
        (name) =>
          `SELECT countIf(h = ${hmac(key, "'x'")}) || '/' || count() || ' ' FROM ${name}`,
      )
      .join(" UNION ALL ");
  const first = await dev(project, ...sql(insert, right("first-key")));
  expect(first.stdout.split(/\s+/).filter(Boolean)).toEqual([
    "1/1",
    "1/1",
    "1/1",
  ]);

  // A new view runs with its key, and the message does not show it.
  await writeFile(
    join(project.root, "schema/n.sql"),
    `CREATE MATERIALIZED VIEW n TO d AS SELECT id, concat(${hmac("first-key")}, toString(sipHash64Keyed((toUInt64(1987654321098765), toUInt64(1987654321098765)), s))) AS h FROM t;\n`,
  );
  const added = await dev(project, ...sql("SELECT 1"));
  expect(added.stderr).toContain("CREATE MATERIALIZED VIEW n TO d AS SELECT");
  expect(added.stderr).not.toMatch(/first-key|1987654321098765/);

  await writeFile(
    join(project.root, "schema/t.sql"),
    table("second-key") + ";\n",
  );
  const stopped = await dev(project, ...sql("SELECT 'ran'"));
  expect(stopped.code).toBe(1);
  expect(stopped.stdout).not.toContain("ran");
  expect(stopped.stderr).toContain("t: ClickHouse returns [HIDDEN]");
  expect(stopped.stderr).toContain("clickbox dev --reset");
  expect(stopped.stderr).not.toMatch(/(first|second)-key/);

  const reset = await dev(
    project,
    "--reset",
    ...sql(
      insert,
      `SELECT countIf(h = ${hmac("second-key", "'x'")}) || '/' || count() FROM t`,
    ),
  );
  expect(reset.stdout.trim()).toBe("1/1");
}, 120_000);
