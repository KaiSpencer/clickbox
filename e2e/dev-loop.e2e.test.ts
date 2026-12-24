import { cp, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
  createProject,
  dev,
  docker,
  isRunning,
  requests,
  sql,
  start,
  until,
  type Project,
  spawn,
} from "./dev-project.ts";
import { cli } from "./fixtures.ts";

const table = (columns: string) =>
  `CREATE TABLE events (${columns}) ENGINE = MergeTree ORDER BY id;\n`;
const save = ({ root }: Project, text: string, name = "events") =>
  writeFile(join(root, "schema", name + ".sql"), text);

/** What a session said since the last look. */
function reader(output: () => string) {
  let from = 0;
  return async (text: string) => {
    await until(JSON.stringify(text), () =>
      output().includes(text, from),
    ).catch((error) => {
      throw Error(error.message + " in\n" + output());
    });
    const end = output().indexOf(text, from) + text.length;
    const said = output().slice(from, end);
    from = end;
    return said;
  };
}

async function connect(project: Project) {
  const { stdout } = await dev(project, "url");
  const url = new URL(stdout.trim());
  return async (body: string) => {
    const response = await fetch(url.origin + "/?database=dev", {
      method: "POST",
      body,
      headers: {
        authorization: "Basic " + btoa(url.username + ":" + url.password),
      },
    });
    const text = (await response.text()).trim();
    if (!response.ok) throw Error(text);
    return text;
  };
}
const columns =
  "SELECT arrayStringConcat(groupArray(name), ',') FROM (SELECT name FROM system.columns WHERE database = 'dev' AND table = 'events' ORDER BY position)";

test("applies safe saves in place and leaves the database alone otherwise", async () => {
  const project = await createProject({});
  const { root } = project;
  await save(project, table("id UInt64, name String"));
  await mkdir(join(root, "queries"));
  await writeFile(join(root, "queries/names.sql"), "SELECT name FROM events\n");
  const session = start(project);
  const said = reader(() => session.output.stderr);
  await said("Listening on");
  const query = await connect(project);
  await query("INSERT INTO events VALUES (1, 'a')");

  await save(project, table("id UInt64, name String, city String"));
  await said("Applied 1 change:");
  await said("ALTER TABLE events ADD COLUMN city String;");
  await said("clickbox migrate generate");
  await said("Checked 1 query against schema/ · no errors");
  expect(await query("SELECT id, name FROM events")).toBe("1\ta");

  // Invalid SQL ends nothing.
  await save(project, "CREATE TABLE events (id Nope");
  expect(await said("Nothing was changed.")).toContain("schema/events.sql");
  expect(session.child.exitCode).toBe(null);

  // This loses values, and breaks the query.
  await save(project, table("id UInt64, city String"));
  const refused = await said("clickbox dev --reset.");
  expect(refused).toContain("events.name: stored values will be lost.");
  expect(refused).toContain("Nothing was changed.");
  await said("queries/names.sql");
  expect(await query("SELECT id, name FROM events")).toBe("1\ta");

  await save(project, table("id UInt64, name String, city String"));
  await said("The database matches the saved definitions");

  // Many saves in a row, some of them while an earlier one is applied.
  let last = "id UInt64, name String, city String";
  for (let i = 0; i < 12; i++) {
    last += ", c" + i + " String";
    await save(project, table(last));
    await new Promise((resolve) => setTimeout(resolve, i % 4 ? 40 : 600));
  }
  await until("the last save", async () =>
    (await query(columns)).endsWith(",c11"),
  );
  expect(await query("SELECT id, name FROM events")).toBe("1\ta");

  // A Git checkout can replace the whole directory.
  await cp(join(root, "schema"), join(root, "next"), { recursive: true });
  await writeFile(
    join(root, "next/totals.sql"),
    "CREATE TABLE totals (n UInt64) ENGINE = SummingMergeTree ORDER BY tuple();\n",
  );
  await rename(join(root, "schema"), join(root, "old"));
  await rename(join(root, "next"), join(root, "schema"));
  await said("CREATE TABLE totals");
  await mkdir(join(root, "external"));
  await writeFile(
    join(root, "external/users.sql"),
    "CREATE TABLE users (id UInt64) ENGINE = MergeTree ORDER BY id;\n",
  );
  await said("CREATE TABLE users");
  expect(await query("SELECT count() FROM events")).toBe("1");

  // CREATE OR REPLACE VIEW would delete a table that took the name.
  await save(project, "CREATE VIEW named AS SELECT name FROM events", "named");
  await said("CREATE VIEW named");
  await query("DROP VIEW named");
  await query("CREATE TABLE named (n UInt8) ENGINE = MergeTree ORDER BY n");
  await query("INSERT INTO named VALUES (42)");
  await save(project, "CREATE VIEW named AS SELECT id FROM events", "named");
  expect(await said("Nothing was changed.")).toContain(
    "named: something in the database has this name",
  );
  expect(await query("SELECT * FROM named")).toBe("42");
  await query("DROP TABLE named");
  // The user made this view, so no save drops it, even with the same query.
  await query("CREATE VIEW named AS SELECT name FROM events");
  await rm(join(root, "schema/named.sql"));
  expect(await said("Nothing was changed.")).toContain(
    "named: somebody replaced this view here",
  );
  expect(await query("SELECT * FROM named")).toBe("a");
  await query("DROP VIEW named");
  await save(project, "CREATE VIEW other AS SELECT id FROM events", "other");
  await said("CREATE VIEW other");
  await said("named: not dropped, because it is already gone.");
  await rm(join(root, "schema/other.sql"));
  await said("DROP VIEW other");

  session.child.kill("SIGTERM");
  expect(await session.code).toBe(143);
  expect(await isRunning(project.name)).toBe(false);

  // Edits between two sessions follow the same rules.
  await save(project, table(last + ", later String"));
  const kept = await dev(project, ...sql("SELECT count() FROM events"));
  expect(kept, kept.stderr).toMatchObject({ code: 0, stdout: "1\n" });
  expect(kept.stderr).toContain("ADD COLUMN later String");
  expect(requests).toBe(0);
}, 180_000);

test("--reset-on-change creates the database again while the command runs", async () => {
  const project = await createProject({});
  await save(project, table("id UInt64, name String"));
  const session = start(
    project,
    "--reset-on-change",
    "--",
    process.execPath,
    "-e",
    `process.on("SIGTERM", () => process.exit(5)); setInterval(() => {}, 1000)`,
  );
  const said = reader(() => session.output.stderr);
  await said("Listening on");
  const query = await connect(project);
  await query("INSERT INTO events VALUES (1, 'a')");
  await save(project, table("id UInt64, name String, city String"));
  await said("Applied 1 change:");
  expect(await query("SELECT count() FROM events")).toBe("1");

  await save(project, table("id UInt64"));
  const reset = await said("Deleted all local rows");
  expect(reset).toContain("events.name: stored values will be lost.");
  await said("Created 1 object");
  expect(await query(columns)).toBe("id");
  expect(await query("SELECT count() FROM events")).toBe("0");

  session.child.kill("SIGTERM");
  expect(await session.code).toBe(5);
}, 180_000);

// Connects its own input and output to a new terminal.
const terminal = `import os, pty, select, sys
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])
inputs = [0, fd]
while True:
    ready = select.select(inputs, [], [])[0]
    if 0 in ready:
        data = os.read(0, 4096)
        if data:
            os.write(fd, data)
        else:
            inputs.remove(0)
    if fd in ready:
        try:
            data = os.read(fd, 4096)
        except OSError:
            break
        if not data:
            break
        os.write(1, data)
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
`;
function inTerminal(
  { root }: Project,
  args: string[] = [],
  shell: string[] = [],
) {
  const child = spawn(
    "python3",
    ["-c", terminal, ...shell, process.execPath, cli, "dev", ...args],
    { cwd: root, stdio: ["pipe", "pipe", "inherit"] },
  );
  let output = "";
  child.stdout.on("data", (data) => (output += data));
  return {
    type: (text: string) => child.stdin.write(text),
    said: reader(() => output),
    code: new Promise((resolve) => child.once("close", resolve)),
  };
}

test("r deletes local rows in a terminal, and only then", async () => {
  const project = await createProject({});
  await save(project, table("id UInt64, name String"));
  const session = inTerminal(project);
  await session.said("Listening on");
  const query = await connect(project);
  await query("INSERT INTO events VALUES (1, 'a')");

  // Nothing asked for a reset, so this only leads to a question.
  session.type("r\n");
  await session.said("To confirm, type r and press Enter.");

  // The answer to that question does not cover a save that comes in between.
  await save(project, table("id UInt64"));
  session.type("r\n");
  await session.said("so r was not used");
  await session.said(
    "Type r and press Enter to delete all local rows and create the database again.",
  );
  session.type("\nreset\n");
  await save(project, "CREATE TABLE");
  await session.said("Nothing was changed.");
  // Never delete rows for definitions that cannot be created.
  session.type("r\n");
  await session.said("To confirm, type r and press Enter.");
  session.type("r\n");
  await session.said("Nothing was changed.");
  expect(await query("SELECT count() FROM events")).toBe("1");

  // Ctrl+D sends an r without Enter. A later Enter does not complete it.
  session.type("r\x04");
  await save(project, table("id UInt64"));
  await session.said("Type r and press Enter");
  session.type("\n");
  await new Promise((resolve) => setTimeout(resolve, 1000));
  expect(await query("SELECT count() FROM events")).toBe("1");
  session.type("r\n");
  await session.said("Deleted all local rows");
  expect(await query(columns)).toBe("id");
  session.type("\x03");
  expect(await session.code).toBe(130);
  expect(await isRunning(project.name)).toBe(false);

  // At the start too. A command reads the terminal itself, so it ends there.
  await save(project, table("id UInt64, name String").replace("id;", "name;"));
  const command = inTerminal(project, ["--", "true"]);
  await command.said("Run clickbox dev --reset to delete all local rows");
  expect(await command.code).toBe(1);
  const paused = inTerminal(project);
  await paused.said("Type r and press Enter");
  await paused.said("Listening on");
  // Neither of these is r and Enter.
  paused.type("r\x04\x04");
  await paused.said("r no longer works here");
  await new Promise((resolve) => setTimeout(resolve, 1000));
  expect(await (await connect(project))("EXISTS TABLE events")).toBe("1");
  expect(await (await connect(project))(columns)).toBe("id");
  paused.type("\x03");
  expect(await paused.code).toBe(130);
  const early = inTerminal(project);
  await early.said("Starting ClickHouse");
  // Too early to know that this needs a decision.
  early.type("r\n");
  await early.said("Listening on");
  await new Promise((resolve) => setTimeout(resolve, 1000));
  expect(await (await connect(project))(columns)).toBe("id");
  early.type("r\n");
  await early.said("Deleted all local rows");
  early.type("\x03");
  expect(await early.code).toBe(130);

  // The system would suspend a background job that reads the terminal.
  const job = inTerminal(
    project,
    [],
    ["/bin/sh", "-c", 'set -m; "$0" "$@" & wait $!; echo "code $?"'],
  );
  await job.said("Listening on");
  await save(project, table("id UInt64"));
  await job.said("stop this and run clickbox dev --reset.");
  await docker("stop", project.name);
  await job.said("code 1");
}, 180_000);

test("an edit undone during the start deletes nothing", async () => {
  const project = await createProject({});
  const whole = table("id UInt64, name String");
  await save(project, whole);
  const count = sql("SELECT count() FROM events");
  expect(
    await dev(project, ...sql("INSERT INTO events VALUES (1, 'a')")),
  ).toMatchObject({ code: 0 });
  await save(project, table("id UInt64"));
  const session = start(project, "--reset-on-change", ...count);
  await reader(() => session.output.stderr)("Starting ClickHouse");
  await save(project, whole);
  expect(await session.code, session.output.stderr).toBe(0);
  expect(session.output.stdout).toBe("1\n");
  expect(session.output.stderr).not.toContain("Deleted");
}, 180_000);

test("a container that stops ends the session", async () => {
  const project = await createProject();
  const session = start(project);
  await reader(() => session.output.stderr)("Listening on");
  await docker("stop", project.name);
  expect(await session.code).toBe(1);
  expect(session.output.stderr).toContain("container stopped");
  await rm(join(project.root, "schema"), { recursive: true });
}, 180_000);
