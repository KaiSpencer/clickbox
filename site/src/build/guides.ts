import { readFileSync } from "node:fs";

// Each page is one Markdown file in docs/, the same text GitHub readers see.
// Contributor notes live in docs/contributing/ and never reach the site.
type Guide = [id: string, title: string, icon: string, group?: string | null];
const guides: Guide[] = [
  ["getting-started", "Quickstart", "zap", null],
  ["imports", "Typed SQL imports", "file-code", "Guides"],
  ["clients", "Promise & Effect", "plug"],
  ["inserts", "Inserts", "table-2"],
  ["checks", "Query checks", "list-checks"],
  ["migrations", "Migrations", "layers"],
  ["backfills", "Backfills", "history"],
  ["testing", "Testing", "list-checks"],
  ["editor", "Editor support", "code"],
  ["types", "ClickHouse types", "braces", "Reference"],
  ["native-sql", "SQL analysis", "scan-search"],
  ["cli", "CLI", "terminal"],
  ["configuration", "Configuration", "settings"],
];

// Commands and phrases that only make sense inside a checkout of this
// repository. A page written for people installing from npm must not use them.
const internal =
  /\b(?:nub|nubx|POC)\b|this checkout|repository root|build:tools|pack:packages/;

type Page = [...Guide, markdown?: string];
export const pages: Page[] = [
  ["overview", "Overview", "box", "Start here"],
  ...guides.map(([id, title, symbol, group = null]): Page => {
    const markdown = readFileSync("../docs/" + id + ".md", "utf8");
    let fence = false;
    for (const [index, line] of markdown.split("\n").entries()) {
      if (line.startsWith("```")) fence = !fence;
      const match =
        internal.exec(line) ??
        (id !== "testing" ? /\bvitest\b/.exec(line) : null);
      if (match)
        throw Error(
          `docs/${id}.md:${index + 1} uses "${match[0]}", which is contributor-only. Move it to docs/contributing/.`,
        );
    }
    if (fence) throw Error(`docs/${id}.md has an unclosed code fence`);
    return [id, title, symbol, group, markdown];
  }),
];
