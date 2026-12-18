// Stage the two private runtime packages as ordinary Node ESM tarballs.
// Use locally installed dependency sources so this test never hits a registry.
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  realpathSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { build } from "rolldown";
import { sqlPlugin } from "@clickbox/mapper/plugin";
import assert from "node:assert/strict";

const root = join(import.meta.dirname, "..");
const temp = process.argv[2]!;
function run(cwd: string, cmd: string, ...args: string[]) {
  return execFileSync(cmd, args, {
    cwd,
    encoding: "utf8",
    timeout: 30000,
  }).trim();
}
const npm = (cwd: string, ...args: string[]) =>
  run(
    cwd,
    "npm",
    "--offline",
    "--ignore-scripts",
    "--no-fund",
    "--no-audit",
    ...args,
  );
const version = "0.0.0-test";
const compiler = join(root, "node_modules/.bin/tsc");
run(
  root,
  compiler,
  "--ignoreConfig",
  "--types",
  "node",
  "--module",
  "preserve",
  "--target",
  "esnext",
  "--strict",
  "--skipLibCheck",
  "--declaration",
  "--rewriteRelativeImportExtensions",
  "--rootDir",
  "packages",
  "--outDir",
  temp,
  "packages/clickbox/src/index.ts",
  "packages/effect/src/index.ts",
);
function pack(pkg: string) {
  const dir = join(temp, pkg);
  const manifest = JSON.parse(
    readFileSync(join(root, "packages", pkg, "package.json"), "utf8"),
  );
  if (typeof manifest.exports === "string")
    manifest.exports = { ".": manifest.exports };
  for (const [key, path] of Object.entries<string>(manifest.exports)) {
    manifest.exports[key] = path.replace(/\.ts$/, ".js");
  }
  if (manifest.dependencies.clickbox === "workspace:*")
    manifest.dependencies.clickbox = version;
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ ...manifest, version }),
  );
  return join(dir, npm(dir, "pack", "--silent"));
}
const runtime = pack("clickbox");
const adapter = pack("effect");
function dependency(name: string, base = root) {
  const paths =
    createRequire(join(base, "package.json")).resolve.paths(name) ?? [];
  const dir = paths
    .map((path) => join(path, name))
    .find((path) => existsSync(join(path, "package.json")));
  if (!dir) throw Error("Missing " + name);
  return realpathSync(dir);
}
const rowbinary = dependency(
  "@clickhouse/rowbinary",
  join(root, "packages/clickbox"),
);
const deps = [
  rowbinary,
  dependency("@clickhouse/datatype-parser", rowbinary),
  dependency("@clickhouse/client", import.meta.dirname),
];
for (const entry of ["promise", "consumer"]) {
  const dir = join(temp, entry);
  mkdirSync(dir);
  writeFileSync(join(dir, "package.json"), '{"private":true,"type":"module"}');
  npm(
    dir,
    "install",
    // Link third-party directories without repacking Effect. The Clickbox
    // packages are tarballs, so npm still extracts them into the project.
    entry === "promise" ? "--install-links" : "--no-install-links",
    runtime,
    ...deps,
    ...(entry === "promise" ? [] : [adapter, dependency("effect")]),
  );
  assert(lstatSync(join(dir, "node_modules/clickbox")).isDirectory());
  if (entry === "promise")
    assert(!existsSync(join(dir, "node_modules/effect")));
  else
    assert(lstatSync(join(dir, "node_modules/@clickbox/effect")).isDirectory());
  await build({
    input: join(import.meta.dirname, entry + ".ts"),
    platform: "node",
    plugins: [sqlPlugin],
    external: ["clickbox", "@clickhouse/client", "@clickbox/effect", "effect"],
    output: { file: join(dir, "app.js"), format: "esm" },
  });
  run(dir, process.execPath, "app.js");
}
