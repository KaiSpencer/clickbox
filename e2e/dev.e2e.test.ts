import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { expect, test } from "vitest";
import {
  belongings,
  labels,
  remove,
  serverImage,
} from "../packages/cli/src/dev/container.ts";
import {
  createProject,
  dev,
  docker,
  events,
  inside,
  interceptDocker,
  isRunning,
  requests,
  sql,
  until,
  spawn,
} from "./dev-project.ts";
import { cli } from "./fixtures.ts";

test("keeps data between runs and never uses CLICKBOX_URL", async () => {
  const project = await createProject({
    events,
    totals:
      "CREATE TABLE totals (n UInt64) ENGINE = SummingMergeTree ORDER BY tuple()",
    counts:
      "CREATE MATERIALIZED VIEW counts TO totals AS SELECT count() AS n FROM events",
  });
  const first = await dev(
    project,
    ...sql("INSERT INTO events VALUES (1), (2)", "SELECT sum(n) FROM totals"),
  );
  expect(first, first.stderr).toMatchObject({ code: 0, stdout: "2\n" });
  expect(first.stderr).toContain("Created 3 objects");
  expect(await isRunning(project.name)).toBe(false);
  const port = await docker("port", project.name).catch(() => "");
  expect(port).toBe("");

  const second = await dev(project, ...sql("SELECT count() FROM events"));
  expect(second, second.stderr).toMatchObject({ code: 0, stdout: "2\n" });
  const address = /127\.0\.0\.1:\d+/;
  expect(address.exec(second.stderr)![0]).toBe(address.exec(first.stderr)![0]);

  // The old port is taken, so the server moves and keeps its data.
  const taken = Number(address.exec(first.stderr)![0].split(":")[1]);
  const other = createServer().listen(taken, "127.0.0.1");
  await new Promise((resolve) => other.once("listening", resolve));
  const moved = await dev(project, ...sql("SELECT count() FROM events"));
  other.close();
  expect(moved, moved.stderr).toMatchObject({ code: 0, stdout: "2\n" });
  expect(moved.stderr).toContain("address changed");

  // A changed definition alone deletes nothing.
  await writeFile(
    join(project.root, "schema/events.sql"),
    events.replace("ORDER BY id", "ORDER BY tuple()") + ";\n",
  );
  const outdated = await dev(project, ...sql("SELECT 1"));
  expect(outdated).toMatchObject({ code: 1, stdout: "" });
  expect(outdated.stderr).toContain("--reset to delete all local rows");
  expect(await inside(project.name, "SELECT count() FROM dev.events")).toBe(
    "2",
  );

  const reset = await dev(
    project,
    "--reset",
    ...sql(
      "SELECT count(), (SELECT sorting_key FROM system.tables WHERE name = 'events' AND database = 'dev') = '' FROM events",
    ),
  );
  expect(reset, reset.stderr).toMatchObject({ code: 0, stdout: "0\t1\n" });
  expect(reset.stderr).toContain("Deleted all local rows");
  expect(requests).toBe(0);
}, 180_000);

test("remove deletes only what belongs to this project", async () => {
  const project = await createProject();
  const neighbour = await createProject();
  expect(await dev(project, "--", "true")).toMatchObject({ code: 0 });
  // Similar names and labels, but another project.
  const kept = [project.name + "-other", neighbour.name + "-26.8"];
  await docker("volume", "create", kept[0]!);
  await docker(
    "volume",
    "create",
    "--label",
    labels.project + "=" + neighbour.root,
    kept[1]!,
  );
  const volume = project.name + "-" + serverImage().release;
  const listed = await dev(project, "list");
  expect(listed.stdout).toContain(project.root + "  ClickHouse");
  expect(listed.stdout).toContain(neighbour.root + "  ClickHouse");

  const preview = await dev(project, "remove");
  expect(preview.code).toBe(1);
  expect(preview.stdout).toBe(
    `This deletes the development data of ${project.root}:
  container ${project.name}
  volume    ${volume}
Nothing was removed. Pass --yes to remove it.
`,
  );
  await docker("volume", "inspect", volume);

  // Another project can delete its volume while we look.
  const passing = neighbour.name + "-passing";
  await docker(
    "volume",
    "create",
    "--label",
    labels.project + "=" + neighbour.root,
    passing,
  );
  const env = await interceptDocker(
    project,
    `if [ "$1 $2" = "volume inspect" ]; then docker volume rm ${passing} > /dev/null 2>&1; fi`,
  );
  const child = spawn(process.execPath, [cli, "dev", "remove"], {
    cwd: project.root,
    env,
    stdio: ["ignore", "pipe", "ignore"],
  });
  let seen = "";
  child.stdout.on("data", (data) => (seen += data));
  await new Promise((resolve) => child.once("close", resolve));
  expect(seen).toBe(preview.stdout);

  const removed = await dev(project, "remove", "--yes");
  expect(removed).toMatchObject({ code: 0 });
  await expect(docker("volume", "inspect", volume)).rejects.toThrow();
  await expect(docker("inspect", project.name)).rejects.toThrow();
  for (const name of kept) await docker("volume", "inspect", name);
  expect((await dev(project, "remove", "--yes")).stdout).toContain(
    "Nothing to remove",
  );
}, 180_000);

const prepare = <A>(run: () => Promise<A>) => Effect.promise(run);
it.live(
  "remove spares a volume that took the name after the listing",
  () =>
    Effect.gen(function* () {
      const project = yield* prepare(() => createProject());
      const volume = project.name + "-" + serverImage().release;
      const create = (id: string) =>
        docker(
          "volume",
          "create",
          "--label",
          labels.project + "=" + project.root,
          "--label",
          labels.id + "=" + id,
          volume,
        );
      yield* prepare(() => create("listed"));
      const listed = yield* belongings(project.root);
      const removing = remove(project.root, listed, () => {}).pipe(Effect.flip);

      yield* prepare(() => docker("volume", "rm", volume));
      yield* prepare(() => create("other"));
      expect(String(yield* removing)).toContain("replaced");
      yield* prepare(() => docker("volume", "rm", volume));
      yield* prepare(() => docker("volume", "create", volume));
      expect(String(yield* removing)).toContain("did not create this");
      yield* prepare(() => docker("volume", "inspect", volume));
    }),
  180_000,
);

test("refuses a container or volume that it did not create", async () => {
  const { image, release } = serverImage();
  const project = await createProject();
  const volume = project.name + "-" + release;
  await docker("create", "--name", project.name, image);
  const container = await dev(project, "--", "true");
  expect(container.code).toBe(1);
  expect(container.stderr).toContain("did not create this");
  expect(await isRunning(project.name)).toBe(false);
  await expect(docker("volume", "inspect", volume)).rejects.toThrow();
  expect((await dev(project, "remove", "--yes")).stdout).toContain(
    "Nothing to remove",
  );
  await docker("rm", "-v", project.name);

  await docker(
    "volume",
    "create",
    "--label",
    labels.project + "=/somewhere/else",
    volume,
  );
  const data = await dev(project, "--", "true");
  expect(data.code).toBe(1);
  expect(data.stderr).toContain("did not create this");
  await expect(docker("inspect", project.name)).rejects.toThrow();
  await docker("volume", "rm", volume);

  // Every label but the ID, which only clickbox dev writes.
  await docker(
    "volume",
    "create",
    "--label",
    labels.project + "=" + project.root,
    "--label",
    labels.release + "=" + release,
    volume,
  );
  const unnamed = await dev(project, "--", "true");
  expect(unnamed.code).toBe(1);
  expect(unnamed.stderr).toContain("no clickbox.dev.id label");
  expect(unnamed.stderr).toContain("Nothing was changed");
  // No container ever used it, so it is still empty.
  await expect(docker("inspect", project.name)).rejects.toThrow();
  await docker("volume", "rm", volume);

  // Our labels and port, but Docker also opens every other port.
  await docker(
    "create",
    "--name",
    project.name,
    "--label",
    labels.project + "=" + project.root,
    "-P",
    "-p",
    "127.0.0.1::8123",
    "-v",
    volume + ":/var/lib/clickhouse",
    image,
  );
  const all = await dev(project, "--", "true");
  expect(all.code).toBe(1);
  expect(all.stderr).toContain("only on 127.0.0.1");
  expect(await isRunning(project.name)).toBe(false);
  await docker("rm", project.name);

  // Reachable from the network.
  await docker(
    "create",
    "--name",
    project.name,
    "--label",
    labels.project + "=" + project.root,
    "-p",
    "8123",
    "-v",
    volume + ":/var/lib/clickhouse",
    image,
  );
  const open = await dev(project, "--", "true");
  expect(open.code).toBe(1);
  expect(open.stderr).toContain("only on 127.0.0.1");
  expect(await isRunning(project.name)).toBe(false);
  await docker("start", project.name);
  const address = await dev(project, "url");
  expect(address).toMatchObject({ code: 1, stdout: "" });
}, 180_000);

test("does not start on a volume that was replaced during startup", async () => {
  const project = await createProject();
  const volume = project.name + "-" + serverImage().release;
  const env = await interceptDocker(
    project,
    `if [ "$1" = create ]; then
  docker volume rm ${volume} > /dev/null
  docker volume create --label ${labels.project}=/somewhere/else ${volume} > /dev/null
fi`,
  );
  const child = spawn(process.execPath, [cli, "dev", "--", "true"], {
    cwd: project.root,
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  let output = "";
  child.stderr.on("data", (data) => (output += data));
  const code = await new Promise((resolve) => child.once("close", resolve));
  expect(code, output).toBe(1);
  expect(output).toContain("replaced it during startup");
  // The container is gone, so nothing ever ran on that volume.
  await expect(docker("inspect", project.name)).rejects.toThrow();
  await docker("volume", "inspect", volume);
}, 180_000);

test("lets only one of two sessions that start together run", async () => {
  const project = await createProject();
  expect(await dev(project, "--", "true")).toMatchObject({ code: 0 });
  // Another user of this Docker has a lock that we cannot see. Their session
  // gets the name between our look at the old container and our own.
  const env = await interceptDocker(
    project,
    `if [ "$1" = rm ] && mkdir "${project.root}/raced" 2> /dev/null; then
  docker rm ${project.name} > /dev/null
  docker create --name ${project.name} --label ${labels.project}=${project.root} -v ${project.name}-${serverImage().release}:/var/lib/clickhouse ${serverImage().image} > "${project.root}/theirs"
  docker start ${project.name} > /dev/null
fi`,
  );
  const child = spawn(process.execPath, [cli, "dev", "--reset", "--", "true"], {
    cwd: project.root,
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  let output = "";
  child.stderr.on("data", (data) => (output += data));
  const code = await new Promise((resolve) => child.once("close", resolve));
  expect(code, output).toBe(1);
  expect(output).toContain("Another session has just started");
  expect(await isRunning(project.name)).toBe(true);
  expect(await docker("inspect", "-f", "{{.Id}}", project.name)).toBe(
    (await readFile(join(project.root, "theirs"), "utf8")).trim(),
  );
}, 180_000);

test("writes nothing to a server without its own marker", async () => {
  const project = await createProject();
  expect(
    await dev(project, ...sql("INSERT INTO events VALUES (1)")),
  ).toMatchObject({ code: 0 });
  const contents = `SELECT count() FROM dev.events;
SELECT count(), max(position) FROM clickbox_dev.applied;
SELECT count() FROM system.tables WHERE database = 'clickbox_dev'`;

  await inside(
    project.name,
    "ALTER TABLE clickbox_dev.project UPDATE project = '/another/project' WHERE 1 SETTINGS mutations_sync = 1",
  );
  const before = await inside(project.name, contents);
  const foreign = await dev(project, "--reset", "--", "true");
  expect(foreign.code).toBe(1);
  expect(foreign.stderr).toContain("marker belongs to /another/project");
  expect(await inside(project.name, contents)).toBe(before);

  await inside(project.name, "DROP TABLE clickbox_dev.project SYNC");
  const missing = await dev(project, "--reset", "--", "true");
  expect(missing.code).toBe(1);
  expect(missing.stderr).toContain("no Clickbox marker");
  expect(await inside(project.name, contents)).toBe("1\n2\t2\n1");

  // Without the database too, the history still shows that this is not new.
  await inside(project.name, "DROP DATABASE dev SYNC");
  const damaged = await dev(project, "--", "true");
  expect(damaged.code).toBe(1);
  expect(damaged.stderr).toContain("no Clickbox marker");
}, 180_000);

test("deletes rows only with --reset", async () => {
  const project = await createProject();
  const rows = "SELECT count() FROM dev.events";
  expect(
    await dev(project, ...sql("INSERT INTO events VALUES (1)")),
  ).toMatchObject({ code: 0 });
  const refused = async () => {
    const result = await dev(project, "--", "true");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("--reset to delete all local rows");
  };

  const withheld = async () => {
    await docker("start", project.name);
    await until("the server", async () => {
      const { code, stdout, stderr } = await dev(project, "url");
      expect({ code, stdout }).toEqual({ code: 1, stdout: "" });
      return stderr.includes("not ready");
    });
    await docker("stop", project.name);
  };

  // As if the last creation was interrupted, but with a row.
  await inside(
    project.name,
    "INSERT INTO clickbox_dev.applied VALUES (3, 'creating', '[]')",
  );
  await refused();
  expect(await inside(project.name, rows)).toBe("1");
  await withheld();

  await inside(project.name, "TRUNCATE TABLE clickbox_dev.applied SYNC");
  await refused();
  expect(await inside(project.name, rows)).toBe("1");

  // Without rows too: an application that knows the address may add some.
  await inside(
    project.name,
    "INSERT INTO clickbox_dev.applied VALUES (1, 'creating', '[]'); TRUNCATE TABLE dev.events SYNC",
  );
  await refused();
  expect(await dev(project, "--reset", "--", "true")).toMatchObject({
    code: 0,
  });

  await inside(project.name, "DROP DATABASE dev SYNC");
  await refused();
  await withheld();
  await inside(
    project.name,
    "INSERT INTO clickbox_dev.applied VALUES (9, 'creating', '[]')",
  );
  await refused();
  await inside(project.name, "DROP TABLE clickbox_dev.applied SYNC");
  await refused();
  expect(await dev(project, "--reset", "--", "true")).toMatchObject({
    code: 0,
  });
}, 180_000);

test("does not add a column over the values of a dropped one", async () => {
  const project = await createProject();
  const schema = (column: string) =>
    writeFile(
      join(project.root, "schema/t.sql"),
      `CREATE TABLE t (id UInt64${column}) ENGINE = MergeTree ORDER BY id;\n`,
    );
  const values = "SELECT DISTINCT c FROM t";
  await schema("");
  expect(
    await dev(
      project,
      ...sql("INSERT INTO t (id) SELECT number FROM numbers(1000)"),
    ),
  ).toMatchObject({ code: 0 });
  await docker("start", project.name);
  await until("the server", async () =>
    inside(project.name, "SELECT 1").then(
      () => true,
      () => false,
    ),
  );
  await inside(
    project.name,
    [
      "ALTER TABLE dev.t ADD COLUMN c UInt8 DEFAULT 42",
      "ALTER TABLE dev.t MATERIALIZE COLUMN c SETTINGS mutations_sync = 1",
      "SYSTEM STOP MERGES dev.t",
      "ALTER TABLE dev.t DROP COLUMN c SETTINGS alter_sync = 0",
      "KILL MUTATION WHERE database = 'dev' FORMAT Null",
      "SYSTEM START MERGES dev.t",
    ].join("; "),
  );
  await docker("stop", project.name);
  await schema(", c UInt8 DEFAULT 7");
  const refused = await dev(project, ...sql(values));
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain("values of an earlier column c");
  await schema("");
  expect(await dev(project, ...sql("OPTIMIZE TABLE t FINAL"))).toMatchObject({
    code: 0,
  });
  await schema(", c UInt8 DEFAULT 7");
  expect(await dev(project, ...sql(values))).toMatchObject({
    code: 0,
    stdout: "7\n",
  });

  // Files with one statement need no semicolon.
  for (const name of ["one", "two"])
    await writeFile(
      join(project.root, `schema/${name}.sql`),
      `CREATE MATERIALIZED VIEW ${name} TO t AS SELECT id FROM events`,
    );
  const views =
    "SELECT count() FROM system.tables WHERE database = currentDatabase() AND name IN ('one', 'two')";
  const added = await dev(project, ...sql(views));
  expect(added, added.stderr).toMatchObject({ code: 0, stdout: "2\n" });
}, 180_000);
