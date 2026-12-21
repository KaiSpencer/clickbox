import { readFileSync } from "node:fs";
import { guides, slug } from "../guides.ts";

// Commands and phrases that only make sense inside a checkout of this
// repository. A page written for people installing from npm must not use them.
const internal =
  /\b(?:nub|nubx|POC)\b|this checkout|repository root|build:tools|pack:packages/;

// Each page is one Markdown file in docs/, the same text GitHub readers see.
// Contributor notes live in docs/contributing/ and never reach the site.
type Page = [
  id: string,
  title: string,
  icon: string,
  group: string | null,
  markdown?: string,
];
export const pages: Page[] = [
  ["overview", "Overview", "box", "Start here"],
  ...guides.map((guide): Page => {
    const { id, title, icon } = guide;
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
    return [id, title, icon, "group" in guide ? guide.group : null, markdown];
  }),
];

export const pagePath = (id: string) =>
  id === "overview" ? "/docs/" : "/docs/" + id;

// One search entry per heading, with the text up to the next heading.
export function searchIndex() {
  const entries = [
    {
      label: "Clickbox",
      page: "",
      href: "/docs/",
      text: "overview requirements node.js typescript clickhouse version",
      navTitle: "overview",
    },
  ];
  for (const [id, title, , , markdown] of pages) {
    if (!markdown) continue;
    let fence = false;
    let page = "";
    for (const line of markdown.split("\n")) {
      if (line.startsWith("```")) {
        fence = !fence;
        continue;
      }
      const heading = fence ? null : /^(#{1,3}) (.+)$/.exec(line);
      if (heading) {
        const top = heading[1] === "#";
        const label = heading[2]!.replaceAll("`", "");
        if (top) page = label;
        entries.push({
          label,
          page: top ? "" : page,
          href: pagePath(id) + (top ? "" : "#" + slug(label)),
          text: label.toLowerCase(),
          navTitle: top ? title.toLowerCase() : "",
        });
      } else if (!/^(<!--|\| ---)/.test(line))
        entries.at(-1)!.text +=
          " " +
          line
            .replace(/\]\([^)]*\)/g, "")
            .replace(/[`*|[\]>]/g, "")
            .toLowerCase();
    }
  }
  return entries;
}
