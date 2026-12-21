import { prepareSnippets } from "../../snippets.mjs";
import { pagePath, pages, searchIndex } from "./guides.ts";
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
  writeFileSync("dist/public/docs-search.json", JSON.stringify(searchIndex()));
  const site = "https://clickbox.dev";
  const paths = ["/", ...pages.map(([id]) => pagePath(id)), "/playground/"];
  writeFileSync(
    "dist/public/sitemap.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${paths.map((path) => `  <url><loc>${site + path}</loc></url>`).join("\n")}
</urlset>
`,
  );
  writeFileSync(
    "dist/public/robots.txt",
    `User-agent: *\nAllow: /\n\nSitemap: ${site}/sitemap.xml\n`,
  );
  writeFileSync("dist/snippets.json", JSON.stringify([...snippets]));
  writeFileSync(
    "dist/samples.json",
    JSON.stringify({ frames, ...sample }, (_, v) =>
      v instanceof Map ? { $map: [...v] } : v,
    ),
  );
}
