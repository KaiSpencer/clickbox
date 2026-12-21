import { prepareSnippets } from "../../snippets.mjs";
import { pages } from "./guides.ts";
import { samples } from "./docs-examples.ts";
import { writeFileSync } from "node:fs";
import { examples } from "../../demos.mjs";
import { runtime } from "./runtime.ts";

// chDB and the compiler run once, outside both Vite bundles.
export async function prepare() {
  const [frames, sample, snippets] = await Promise.all([
    examples(),
    runtime(),
    prepareSnippets(pages, samples),
  ]);
  writeFileSync("dist/snippets.json", JSON.stringify([...snippets]));
  writeFileSync(
    "dist/samples.json",
    JSON.stringify({ frames, ...sample }, (_, v) =>
      v instanceof Map ? { $map: [...v] } : v,
    ),
  );
}
