import {
  execFile,
  spawn as spawnProcess,
  type ChildProcess,
} from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { afterAll, beforeAll } from "vitest";
import { containerName } from "../packages/cli/src/dev/container.ts";
import { lockPath } from "../packages/cli/src/dev/lock.ts";
import { cli } from "./fixtures.ts";

const exec = promisify(execFile);
export const docker = async (...args: string[]) =>
  (await exec("docker", args)).stdout.trim();

export const events =
  "CREATE TABLE events (id UInt64) ENGINE = MergeTree ORDER BY id";

// The address in CLICKBOX_URL belongs to somebody else. Count every request.
let production: Server;
let productionUrl = "";
/** Requests that reached the server in CLICKBOX_URL. */
export let requests = 0;
const roots: string[] = [];
const children = new Set<ChildProcess>();
/** Like the one from Node, but a test that fails leaves nothing running. */
export const spawn = ((...args: Parameters<typeof spawnProcess>) => {
  const child = spawnProcess(...args);
  children.add(child);
  return child;
}) as typeof spawnProcess;

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = new Promise((resolve) => child.once("exit", resolve));
  // A session that ends by itself can no longer create a container.
  child.kill("SIGTERM");
  const late = setTimeout(() => child.kill("SIGKILL"), 20_000);
  await exit;
  clearTimeout(late);
}
async function removeData(root: string) {
  const name = containerName(root);
  await docker("rm", "-f", "-v", name).catch((error) => {
    if (!/No such container|already in progress/.test(String(error)))
      throw error;
  });
  const volumes = await docker("volume", "ls", "-q");
  // The names that these tests create. Any other one, such as a copy, stays.
  const created = /^-(\d+\.\d+|other|passing)$/;
  for (const volume of volumes.split("\n"))
    if (volume.startsWith(name) && created.test(volume.slice(name.length)))
      await docker("volume", "rm", "-f", volume);
}
async function removeProject(root: string, keepMarker = false) {
  await removeData(root);
  for (const name of keepMarker ? await readdir(root) : [])
    if (name !== ours) await rm(join(root, name), { recursive: true });
  if (!keepMarker) await rm(root, { recursive: true, force: true });
  for (const suffix of ["", "-journal"])
    await rm(lockPath(root) + suffix, { force: true });
}
// Only these tests use this directory. The name of each project in it starts
// with the process that made it, and it has a file that no other directory has.
const projects = join(tmpdir(), "clickbox-e2e-dev-projects");
const ours = ".clickbox-e2e-project";
const isDirectory = async (path: string) => (await lstat(path)).isDirectory();
/** Whether these tests made this directory. Follows no links. */
async function isOurs(root: string) {
  const marker = join(root, ours);
  return (
    (await isDirectory(root)) &&
    (await lstat(marker)).isFile() &&
    (await readFile(marker, "utf8")) === root
  );
}
// A run that was killed removes nothing, so the next one does it.
async function removeAbandoned() {
  await mkdir(projects, { recursive: true });
  // A link could lead to anything.
  if (!(await isDirectory(projects)))
    throw Error(projects + " is not a directory. Remove it first.");
  const directory = await realpath(projects);
  for (const name of await readdir(directory)) {
    const [, pid] = /^(\d+)-\w{6}$/.exec(name) ?? [];
    if (!pid || isAlive(Number(pid))) continue;
    const root = join(directory, name);
    // Another run can remove the same project at the same time.
    if (!(await isOurs(root).catch(() => false))) continue;
    // Docker can still be creating something for a run that was just killed.
    // Keep the marker for a while, so that a later run finds that too.
    const remove = async () => {
      const { mtimeMs } = await lstat(join(root, ours));
      await removeProject(root, Date.now() - mtimeMs < 3_600_000);
    };
    await remove().catch(() => {});
  }
}

beforeAll(async () => {
  await removeAbandoned();
  production = createServer((_, response) => {
    requests++;
    response.end("1\n");
  }).listen(0, "127.0.0.1");
  await new Promise((resolve) => production.once("listening", resolve));
  productionUrl =
    "http://default:secret@127.0.0.1:" +
    (production.address() as AddressInfo).port +
    "/production";
});
afterAll(async () => {
  production.close();
  await Promise.all(Array.from(children, stop));
  // One that fails must not keep the others.
  const removed = await Promise.allSettled(
    roots.map((root) => removeProject(root)),
  );
  for (const result of removed)
    if (result.status === "rejected") throw result.reason;
});

export async function createProject(
  schema: Record<string, string> = { events },
) {
  const root = await realpath(await mkdtemp(join(projects, process.pid + "-")));
  roots.push(root);
  await writeFile(join(root, ours), root);
  await mkdir(join(root, "schema"));
  for (const [name, sql] of Object.entries(schema))
    await writeFile(join(root, "schema", name + ".sql"), sql + ";\n");
  return { root, name: containerName(root) };
}
export type Project = Awaited<ReturnType<typeof createProject>>;

/** The environment for a `docker` that first runs a shell script. */
export async function interceptDocker({ root }: Project, script: string) {
  const bin = join(root, "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(
    join(bin, "docker"),
    `#!/bin/sh\nPATH=\${PATH#*:}\n${script}\nexec docker "$@"\n`,
  );
  await chmod(join(bin, "docker"), 0o755);
  const env: NodeJS.ProcessEnv = { ...process.env };
  env.PATH = bin + delimiter + env.PATH;
  return env;
}

export function start({ root }: Project, ...args: string[]) {
  const child = spawn(process.execPath, [cli, "dev", ...args], {
    cwd: root,
    env: { ...process.env, CLICKBOX_URL: productionUrl },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const output = { stdout: "", stderr: "" };
  child.stdout.on("data", (data) => (output.stdout += data));
  child.stderr.on("data", (data) => (output.stderr += data));
  const code = new Promise<number | null>((resolve) =>
    child.once("close", resolve),
  );
  return { child, output, code };
}
export async function dev(project: Project, ...args: string[]) {
  const { output, code } = start(project, ...args);
  return { code: await code, ...output };
}
/** Sends queries as the application, while a session runs. */
export async function connect(project: Project) {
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
export async function until(
  what: string,
  check: () => boolean | Promise<boolean>,
) {
  const end = Date.now() + 30_000;
  while (!(await check())) {
    if (Date.now() > end) throw Error("Timed out waiting for " + what);
    await delay(100);
  }
}
export const isRunning = async (name: string) =>
  (await docker("inspect", "-f", "{{.State.Running}}", name)) === "true";
export const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// Runs as the application. It knows the server only through CLICKBOX_URL.
export const sql = (...statements: string[]) => [
  "--",
  process.execPath,
  "-e",
  `(async () => {
  const url = new URL(process.env.CLICKBOX_URL);
  const authorization = "Basic " + btoa(url.username + ":" + url.password);
  for (const body of ${JSON.stringify(statements)}) {
    const response = await fetch(url.origin + "/?database=" + url.pathname.slice(1), { method: "POST", body, headers: { authorization } });
    process.stdout.write(await response.text());
    if (!response.ok) process.exit(9);
  }
})()`,
];
// Change the server behind Clickbox's back, as the container's own client.
export async function inside(name: string, query: string) {
  await docker("start", name);
  const client = () =>
    docker(
      "exec",
      name,
      "sh",
      "-c",
      'clickhouse-client --password "$CLICKHOUSE_PASSWORD" --multiquery --query "$1"',
      "sh",
      query,
    );
  await until("the server", () =>
    docker("exec", name, "wget", "-qO-", "http://127.0.0.1:8123/ping").then(
      () => true,
      () => false,
    ),
  );
  const result = await client();
  await docker("stop", name);
  return result;
}
