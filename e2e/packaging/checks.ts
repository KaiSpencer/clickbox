import assert from "node:assert/strict";
import { existsSync, globSync, readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { manifest, npm } from "../../scripts/packages.ts";
import { checkRuntime } from "./boundary.ts";

export function checkInstall(dir: string, app: string) {
  const modules = join(dir, "node_modules");
  const paths = npm(dir, "ls", "--parseable", "--all", "--omit=dev")
    .split("\n")
    .slice(1);
  const installed = new Set(paths.map((path) => realpathSync(path)));
  for (const path of paths) {
    const name = manifest(path).name;
    if (
      (app === "consumer" || app === "effect-production") &&
      name === "effect"
    )
      continue;
    checkRuntime(name, path);
  }
  for (const path of globSync(
    ["**/node_modules/*/package.json", "**/node_modules/@*/*/package.json"],
    { cwd: dir },
  )) {
    const pkg = join(dir, path, "..");
    const actual = realpathSync(pkg);
    if (app === "promise" || app === "production")
      assert.notEqual(
        manifest(pkg).name,
        "effect",
        "Effect installed in Promise app",
      );
    assert(
      actual.startsWith(realpathSync(modules) + sep),
      "Package escaped install: " + path,
    );
    if (app.endsWith("production"))
      assert(installed.has(actual), "Unexpected production package " + path);
  }
}

export function checkExports(dir: string, name: string) {
  const pkg = join(dir, "node_modules", name);
  const data = manifest(pkg);
  assert(!JSON.stringify(data).includes("workspace:"));
  for (const { default: path, types } of Object.values<{
    default: string;
    types: string;
  }>(data.exports)) {
    assert(
      path.startsWith("./") && path.endsWith(".js") && !path.includes(".."),
    );
    for (const file of [path, types])
      assert(existsSync(join(pkg, file)), name + " missing " + file);
  }
  if (name === "clickbox-cli")
    assert(existsSync(join(pkg, data.typescript.contentMapper.exec[1])));
  if (name === "clickbox") {
    // Applications own the client. A second copy breaks instanceof checks.
    assert(data.peerDependencies["@clickhouse/client"]);
    assert(!data.dependencies["@clickhouse/client"]);
    assert(!existsSync(join(pkg, "node_modules/@clickhouse/client")));
    for (const path of globSync("**/*.d.ts", { cwd: pkg })) {
      const body = readFileSync(join(pkg, path), "utf8");
      if (!path.startsWith("effect/")) checkRuntime(body, path);
      assert(
        !body.includes("workspace:") && !body.includes('"/'),
        "Nonportable declaration " + path,
      );
    }
  }
}
