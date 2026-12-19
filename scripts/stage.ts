import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { artifactsAt, output } from "./packages.ts";

const files = artifactsAt(output);
const { RELEASE_VERSION: version, RELEASE_PACKAGE: selection } = process.env;
const inventory = JSON.parse(
  readFileSync(join(output, "inventory.json"), "utf8"),
);
if (
  !version ||
  !/^\d+\.\d+\.\d+(-rc\.\d+)?$/.test(version) ||
  inventory.some((p: { version: string }) => p.version !== version)
)
  throw Error("Expected the reviewed release version");
if (!selection || !(selection === "all" || Object.hasOwn(files, selection)))
  throw Error("Select a release package");
const tag = version.includes("-") ? "next" : "latest";
console.log(process.env.GITHUB_SHA, tag, inventory);
for (const { name, integrity } of inventory) {
  if (selection !== "all" && selection !== name) continue;
  const response = await fetch(
    "https://registry.npmjs.org/" + encodeURIComponent(name) + "/" + version,
  );
  if (response.ok) {
    if ((await response.json()).dist.integrity !== integrity)
      throw Error("Published integrity mismatch " + name);
    console.log("Already published", name, version);
    continue;
  }
  if (response.status !== 404)
    throw Error("Registry lookup failed " + response.status);
  execFileSync(
    "npm",
    [
      "stage",
      "publish",
      files[name]!.slice(5),
      "--access",
      "public",
      "--tag",
      tag,
      "--ignore-scripts",
    ],
    { cwd: output, stdio: "inherit" },
  );
}
