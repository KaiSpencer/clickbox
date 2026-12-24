import { existsSync, readFileSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "vitest";
import {
  createProject,
  dev,
  docker,
  events,
  interceptDocker,
  isAlive,
  isRunning,
  type Project,
  sql,
  start,
  until,
  spawn,
} from "./dev-project.ts";
import { lockPath } from "../packages/cli/src/dev/lock.ts";
import { cli } from "./fixtures.ts";

// Starts a grandchild and exits with 3 once it is asked to stop.
const application = (file: string) => [
  "--",
  process.execPath,
  "-e",
  `const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const inner = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
process.on("SIGTERM", () => setTimeout(() => process.exit(3), 200));
setInterval(() => {}, 1000);
writeFileSync(${JSON.stringify(file)}, JSON.stringify([process.pid, inner.pid]));`,
];
async function startApplication(project: Project) {
  const file = join(project.root, "pids.json");
  await rm(file, { force: true });
  const running = start(project, ...application(file));
  await until(
    "the application: " + running.output.stderr,
    () => existsSync(file) && readFileSync(file, "utf8").endsWith("]"),
  );
  const pids: number[] = JSON.parse(readFileSync(file, "utf8"));
  expect(pids.every(isAlive)).toBe(true);
  expect(await isRunning(project.name)).toBe(true);
  return { ...running, pids };
}

test("leaves no process or running container behind", async () => {
  const project = await createProject();
  const signalled = await startApplication(project);
  // Clearing the project's cache must not let a second one in.
  await rm(join(project.root, ".clickbox"), { recursive: true, force: true });
  const second = await dev(project, "--", "true");
  expect(second.code).toBe(1);
  expect(second.stderr).toContain("already running");
  const elsewhere = spawn(process.execPath, [cli, "dev", "--", "true"], {
    cwd: project.root,
    env: { ...process.env, HOME: project.root },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let refusal = "";
  elsewhere.stderr.on("data", (data) => (refusal += data));
  await new Promise((resolve) => elsewhere.once("close", resolve));
  expect(refusal).toContain("already running for");
  const inUse = await dev(project, "remove", "--yes");
  expect(inUse.stderr).toContain("already running");
  const address = await dev(project, "url");
  expect(address.stdout).toMatch(
    /^http:\/\/default:[^@]+@127\.0\.0\.1:\d+\/dev\n$/,
  );
  signalled.child.kill("SIGTERM");
  expect(await signalled.code).toBe(3);
  expect(await isRunning(project.name)).toBe(false);
  await until("its children", () => !signalled.pids.some(isAlive));

  // Nothing in the process itself can react to SIGKILL.
  const killed = await startApplication(project);
  const exit = new Promise((resolve) => killed.child.once("exit", resolve));
  killed.child.kill("SIGKILL");
  // A new session can hold the lock before the clean-up is done.
  await exit;
  const next = new DatabaseSync(lockPath(project.root));
  next.exec("BEGIN EXCLUSIVE");
  await until("its children", () => !killed.pids.some(isAlive));
  await until("the container", async () => !(await isRunning(project.name)));
  next.close();

  const orphaned = await startApplication(project);
  await docker("stop", project.name);
  expect(await orphaned.code).toBe(1);
  expect(orphaned.output.stderr).toContain("container stopped");
  await until("its children", () => !orphaned.pids.some(isAlive));

  const interrupted = start(project);
  await until("startup", () =>
    interrupted.output.stderr.includes("Starting ClickHouse"),
  );
  interrupted.child.kill("SIGINT");
  expect(await interrupted.code).toBe(130);
  expect(await isRunning(project.name)).toBe(false);

  expect(await dev(project, "--", "clickbox-no-such-command")).toMatchObject({
    code: 127,
  });
}, 180_000);

test("stops a server that starts after the process was killed", async () => {
  const project = await createProject();
  // The Docker client outlives us, and its request arrives late.
  const started = join(project.root, "started");
  const env = await interceptDocker(
    project,
    `if [ "$1" = start ]; then
  touch "${started}"
  sleep 3
  docker "$@"
  code=$?
  touch "${started}.done"
  exit $code
fi`,
  );
  const child = spawn(process.execPath, [cli, "dev"], {
    cwd: project.root,
    env,
    stdio: "ignore",
  });
  await until("the start", () => existsSync(started));
  child.kill("SIGKILL");
  await until("the late start", () => existsSync(started + ".done"));
  await until("the container", async () => !(await isRunning(project.name)));
  // It stays stopped.
  await delay(2000);
  expect(await isRunning(project.name)).toBe(false);
}, 180_000);

test("leaves a container alone that somebody else started", async () => {
  const project = await createProject();
  expect(await dev(project, "--", "true")).toMatchObject({ code: 0 });
  // Another user of this Docker has a lock that we cannot see.
  await docker("start", project.name);
  for (const args of [["--reset"], ["remove", "--yes"]]) {
    const refused = await dev(project, ...args);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("already running, perhaps for another");
  }
  expect(await isRunning(project.name)).toBe(true);
}, 180_000);

test("stays on one Docker context and stores large definitions", async () => {
  // Together these exceed the default limit of a query, 256 KiB.
  const large = (name: string) =>
    `CREATE TABLE ${name} (id UInt64 COMMENT '${"x".repeat(150_000)}') ENGINE = MergeTree ORDER BY id`;
  const project = await createProject({ a: large("a"), b: large("b") });
  const log = join(project.root, "contexts");
  const real = process.env.DOCKER_CONTEXT;
  // The first attempt to stop the container fails.
  const { DOCKER_HOST: _, ...env } = await interceptDocker(
    project,
    `if [ "$1 $2" = "context inspect" ]; then echo chosen; exit; fi
echo "$1 $DOCKER_CONTEXT" >> "${log}"
${real ? `DOCKER_CONTEXT="${real}"` : "unset DOCKER_CONTEXT"}
if [ "$1" = stop ] && mkdir "${log}.failed" 2> /dev/null; then exit 1; fi`,
  );
  const child = spawn(
    process.execPath,
    [
      cli,
      "dev",
      "--",
      process.execPath,
      "-p",
      "'app: ' + process.env.DOCKER_CONTEXT",
    ],
    {
      cwd: project.root,
      env: { ...env, DOCKER_CONTEXT: "original" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout.on("data", (data) => (output += data));
  child.stderr.on("data", (data) => (output += data));
  const code = await new Promise((resolve) => child.once("close", resolve));
  expect(code, output).toBe(0);
  expect(output).toContain("Created 2 objects");
  expect(output).toContain("app: original");
  const calls = readFileSync(log, "utf8").trim().split("\n");
  expect(calls.filter((call) => call === "stop chosen")).toHaveLength(2);
  expect(await isRunning(project.name)).toBe(false);
  expect(calls.filter((call) => !call.endsWith(" chosen"))).toEqual([]);
}, 180_000);

test("stops a download after the process was killed", async () => {
  const project = await createProject();
  const file = join(project.root, "pull");
  const env = await interceptDocker(
    project,
    `if [ "$1 $2" = "image inspect" ]; then echo "No such image" >&2; exit 1; fi
if [ "$1" = pull ]; then echo $$ > "${file}"; exec sleep 100; fi`,
  );
  // The guard runs elsewhere, so a relative preload must not reach it.
  await writeFile(join(project.root, "preload.cjs"), "");
  const child = spawn(process.execPath, [cli, "dev"], {
    cwd: project.root,
    env: { ...env, NODE_OPTIONS: "--require=./preload.cjs" },
    stdio: "ignore",
  });
  await until(
    "the download",
    () => existsSync(file) && readFileSync(file, "utf8").endsWith("\n"),
  );
  const pid = Number(readFileSync(file, "utf8"));
  expect(isAlive(pid)).toBe(true);
  child.kill("SIGKILL");
  await until("its end", () => !isAlive(pid));
}, 60_000);

// Only a terminal sends Ctrl+C to every process in the group at once.
const terminal = `import os, pty, sys
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])
output = b""
pressed = False
while True:
    try:
        data = os.read(fd, 4096)
    except OSError:
        break
    if not data:
        break
    output += data
    os.write(1, data)
    if not pressed and b"application is up" in output:
        pressed = True
        os.write(fd, b"\\x03")
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
`;
test("returns the command's exit code after Ctrl+C in a terminal", async () => {
  const project = await createProject();
  const child = spawn(
    "python3",
    [
      "-c",
      terminal,
      process.execPath,
      cli,
      "dev",
      "--",
      process.execPath,
      "-e",
      `let count = 0;
const inner = require("node:child_process").spawn(process.execPath, ["-e", "process.on('SIGINT', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });
console.log("inner " + inner.pid);
process.on("SIGINT", () => { console.log("interrupts " + ++count); setTimeout(() => process.exit(4), 1000); });
setInterval(() => {}, 1000);
console.log("application is up");`,
    ],
    { cwd: project.root, stdio: ["ignore", "pipe", "inherit"] },
  );
  let output = "";
  child.stdout.on("data", (data) => (output += data));
  const code = await new Promise((resolve) => child.once("close", resolve));
  expect(code, output).toBe(4);
  // Nothing else tells this one to stop.
  expect(isAlive(Number(/inner (\d+)/.exec(output)![1]))).toBe(false);
  expect(output).toContain("interrupts 1");
  expect(output).not.toContain("interrupts 2");
  expect(output).not.toContain("container stopped");
  expect(await isRunning(project.name)).toBe(false);
}, 180_000);

test("spares other processes in the terminal", async () => {
  const project = await createProject();
  const file = join(project.root, "pids");
  const idle = `${process.execPath} -e "setInterval(() => {}, 1000)"`;
  // The script starts its own process while the command runs, and that process
  // has lost its parent, like the one that the command leaves behind.
  const script = `(sleep 1; until [ -s "${file}" ]; do sleep 0.1; done; ${idle} & echo $! >> "${file}") > /dev/null 2>&1 &
"$1" "$2" dev -- /bin/sh -c '${idle} > /dev/null 2>&1 & echo $! > "${file}"; sleep 3; exit 7'
echo "code $?"
sleep 60`;
  const child = spawn(
    "python3",
    ["-c", terminal, "/bin/sh", "-c", script, "sh", process.execPath, cli],
    { cwd: project.root, stdio: ["ignore", "pipe", "inherit"] },
  );
  let output = "";
  child.stdout.on("data", (data) => (output += data));
  // The script stays, because the end of a terminal ends all its processes.
  await until("the exit code", () => output.includes("code "));
  const [ours, other] = readFileSync(file, "utf8").trim().split("\n");
  try {
    expect(output).toContain("code 7");
    expect(isAlive(Number(ours)), output).toBe(false);
    expect(isAlive(Number(other)), output).toBe(true);
  } finally {
    child.kill();
    if (isAlive(Number(other))) process.kill(Number(other), "SIGKILL");
  }
}, 180_000);

test("checks definitions first and adapts what one server cannot run", async () => {
  const project = await createProject({
    events: "CREATE TABLE events (id Nope)",
  });
  const invalid = await dev(project, "--", "true");
  expect(invalid.code).toBe(1);
  expect(invalid.stderr).toContain("schema/events.sql");
  await writeFile(join(project.root, "tsconfig.json"), "{}");
  const unmapped = await dev(project, "url");
  expect(unmapped).toEqual({
    code: 1,
    stdout: "",
    stderr: `Expected clickbox-cli in ${join(project.root, "tsconfig.json")}. To add it, run clickbox init in the directory of that file.\n`,
  });
  await rm(join(project.root, "tsconfig.json"));
  await expect(docker("inspect", project.name)).rejects.toThrow();

  await writeFile(
    join(project.root, "schema/events.sql"),
    events.replace(
      "MergeTree",
      "ReplicatedMergeTree('/t/{shard}', '{replica}')",
    ) + ";\n",
  );
  // This server does not have the user.
  await writeFile(
    join(project.root, "schema/seen.sql"),
    "CREATE VIEW seen DEFINER = reporting SQL SECURITY DEFINER AS SELECT * FROM events;\n",
  );
  const adapted = await dev(
    project,
    ...sql(
      "SELECT engine FROM system.tables WHERE database = currentDatabase() ORDER BY name",
    ),
  );
  expect(adapted, adapted.stderr).toMatchObject({
    code: 0,
    stdout: "MergeTree\nView\n",
  });
  expect(adapted.stderr).toContain(
    "seen: runs without its DEFINER or SQL SECURITY clause",
  );
  expect(
    adapted.stderr.split(
      "ReplicatedMergeTree → MergeTree on this single server",
    ),
  ).toHaveLength(2);
}, 180_000);
