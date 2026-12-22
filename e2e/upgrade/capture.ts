// Save the state a Clickbox version leaves behind, as a new example in saved/.
//   node upgrade/capture.ts <file name>            From packages/cli/dist
//   node upgrade/capture.ts <file name> <version>  From that npm release
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@clickhouse/client";
import { json, manifest, npm, root } from "../../scripts/packages.ts";
import { serverUrl } from "../setup.ts";
import {
  createTarget,
  dropTarget,
  leaveState,
  runner,
  saveState,
} from "./state.ts";

const [file, version] = process.argv.slice(2);
if (!file) throw Error("Name the example, for example 03.json");
const temp = mkdtempSync(join(tmpdir(), "clickbox-capture-"));
const server = process.env.CLICKBOX_E2E_URL ?? serverUrl;
const client = createClient({ url: server });
const dir = join(temp, "state");
mkdirSync(dir);
const target = await createTarget(client, server, dir);
try {
  let bin = ["node", join(root, "packages/cli/dist/index.js")];
  if (version) {
    json(join(temp, "package.json"), {
      private: true,
      devDependencies: { "clickbox-cli": version },
    });
    npm(temp, "install", "--prefer-online");
    bin = [join(temp, "node_modules/.bin/clickbox")];
  }
  const [major, minor] = (
    version ?? manifest(join(root, "packages/cli")).version
  )
    .split(".")
    .map(Number);
  const ranged = major > 0 || minor >= 6;
  await leaveState(runner(bin as [string, ...string[]]), target, ranged);
  const saved = await saveState(target, version ?? "unreleased", ranged);
  writeFileSync(
    join(import.meta.dirname, "saved", file),
    JSON.stringify(saved, null, 2) + "\n",
  );
} finally {
  await dropTarget(target);
  await client.close();
  rmSync(temp, { recursive: true, force: true });
}
