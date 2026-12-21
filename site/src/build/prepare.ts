import { writeFileSync } from "node:fs";
import { examples } from "../../demos.mjs";
import { runtime } from "./runtime.ts";

// chDB and the compiler run once, outside both Vite bundles.
export async function prepare() {
  const [frames, sample] = await Promise.all([examples(), runtime()]);
  writeFileSync(
    "dist/samples.json",
    JSON.stringify({ frames, ...sample }, (_, v) =>
      v instanceof Map ? { $map: [...v] } : v,
    ),
  );
}
