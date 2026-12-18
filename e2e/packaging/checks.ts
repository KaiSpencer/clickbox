import assert from "node:assert/strict";
import { existsSync, globSync, readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { manifest, npm } from "./pack.ts";
import { checkRuntime } from "./boundary.ts";

export function checkInstall(dir: string, app: string) {
  const modules = join(dir, "node_modules");
  const paths = npm(dir, "ls", "--parseable", "--all", "--omit=dev")
    .split("\n")
    .slice(1);
  const installed = new Set(paths.map((path) => realpathSync(path)));
  if (app !== "consumer")
    for (const path of paths) checkRuntime(manifest(path).name, path);
  for (const path of globSync(
    ["**/node_modules/*/package.json", "**/node_modules/@*/*/package.json"],
    { cwd: dir },
  )) {
    const pkg = join(dir, path, "..");
    const actual = realpathSync(pkg);
    assert(
      actual.startsWith(realpathSync(modules) + sep),
      "Package escaped install: " + path,
    );
    if (app === "production")
      assert(installed.has(actual), "Unexpected production package " + path);
  }
}

export function checkExports(dir: string, name: string) {
  const pkg = join(dir, "node_modules", name);
  const data = manifest(pkg);
  assert(!JSON.stringify(data.dependencies).includes("workspace:"));
  for (const path of Object.values<string>(data.exports)) {
    assert(
      path.startsWith("./") && path.endsWith(".js") && !path.includes(".."),
    );
    for (const file of [path, path.replace(/\.js$/, ".d.ts")])
      assert(existsSync(join(pkg, file)), name + " missing " + file);
  }
  if (name === "@clickbox/mapper")
    assert(existsSync(join(pkg, data.typescript.contentMapper.exec[1])));
  if (name === "clickbox")
    for (const path of globSync("**/*.d.ts", { cwd: pkg })) {
      const body = readFileSync(join(pkg, path), "utf8");
      checkRuntime(body, path);
      assert(
        !body.includes("workspace:") && !body.includes('"/'),
        "Nonportable declaration " + path,
      );
    }
}
