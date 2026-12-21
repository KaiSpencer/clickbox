import assert from "node:assert/strict";
import { execFileSync, spawnSync, spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  rmSync,
} from "node:fs";
import { artifactsAt, output, json, manifest, npm } from "./packages.ts";
const packages = artifactsAt(output);
const cwd = mkdtempSync(join(tmpdir(), "clickbox-smoke-"));
try {
  for (const key of ["CLICKBOX_URL", "NODE_PATH", "NODE_OPTIONS"])
    delete process.env[key];
  json(join(cwd, "package.json"), {
    private: true,
    dependencies: { "clickbox-cli": packages["clickbox-cli"] },
  });
  npm(cwd, "install", "--prefer-offline");
  const modules = join(cwd, "node_modules");
  assert(!existsSync(join(modules, "clickbox")));
  const bin = join(modules, ".bin/clickbox");
  const run = (...args: string[]) =>
    execFileSync(bin, args, { cwd, encoding: "utf8", timeout: 30000 });
  assert.equal(
    run("--version").trim(),
    manifest(join(modules, "clickbox-cli")).version,
  );
  assert.match(run("--help"), /clickbox init/);
  assert.match(run("bench", "--help"), /--compare/);
  assert.match(run("migrate", "--help"), /migrate/);
  const server = spawn(bin, ["lsp"], { cwd, timeout: 15000 });
  try {
    const message = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { capabilities: {}, rootUri: null, processId: null },
    });
    server.stdin.write(
      "Content-Length: " + message.length + "\r\n\r\n" + message,
    );
    let response = "";
    for await (const chunk of server.stdout) {
      response += chunk;
      if (response.includes('"capabilities"')) break;
    }
    assert.match(response, /"capabilities"/);
  } finally {
    server.kill();
  }
  const sub = join(cwd, "apps/example");
  mkdirSync(join(sub, "src"), { recursive: true });
  json(join(sub, "package.json"), { private: true });
  execFileSync(bin, ["init"], { cwd: join(sub, "src") });
  assert(existsSync(join(sub, "tsconfig.json")));
  const config = join(cwd, "tsconfig.json");
  assert.match(run("init", "--dry-run"), /contentMappers/);
  assert(!existsSync(config));
  run("init");
  const first = readFileSync(config, "utf8");
  run("init");
  assert.equal(readFileSync(config, "utf8"), first);
  mkdirSync(join(cwd, "queries"));
  writeFileSync(join(cwd, "queries/test.sql"), "SELECT id FROM events");
  run("migrate", "init");
  mkdirSync(join(cwd, "migrations/20261218090000_create_events"));
  writeFileSync(
    join(cwd, "migrations/20261218090000_create_events/001_table.sql"),
    "CREATE TABLE events (id UInt64) ENGINE = Memory",
  );
  assert.equal(JSON.parse(run("check", "--json", "queries")).checked, 1);
  const failure = (...args: string[]) => {
    const result = spawnSync(bin, ["check", "--json", ...args, "queries"], {
      cwd,
      encoding: "utf8",
      timeout: 30000,
    });
    assert(result.status);
    return JSON.parse(result.stdout).diagnostics[0].message;
  };
  assert.match(failure("--live"), /CLICKBOX_URL/);
  writeFileSync(join(cwd, "queries/bad.sql"), "SELECT (");
  assert(failure());
  rmSync(join(cwd, "queries/bad.sql"));
  rmSync(join(modules, "@chdb"), { recursive: true, force: true });
  assert.match(failure(), /chDB unavailable.*--live/);
  json(join(cwd, "package.json"), { private: true, dependencies: packages });
  npm(cwd, "install", "--prefer-offline");
  npm(cwd, "ls", "--all");
  assert(!existsSync(join(modules, "effect")));
  // One client copy, or instanceof checks for errors and tuples fail silently.
  const runtime = manifest(join(modules, "clickbox"));
  assert.equal(runtime.peerDependencies["@clickhouse/client"], "^1.26.0");
  assert(!runtime.dependencies["@clickhouse/client"]);
  assert(existsSync(join(modules, "@clickhouse/client")));
  assert(
    !existsSync(join(modules, "clickbox/node_modules/@clickhouse/client")),
  );
  execFileSync(
    process.execPath,
    [
      "--import",
      "clickbox-cli/register",
      "--input-type=module",
      "-e",
      'import "./queries/test.sql"; import "clickbox"; import "clickbox/testing";',
    ],
    { cwd, timeout: 30000 },
  );
  console.log("Packed consumers passed", process.platform, process.arch);
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
