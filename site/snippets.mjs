import hljs from "highlight.js";
import { readFileSync } from "node:fs";

import { mapper, workspaceTwoslash } from "./inference.mjs";
import { sqlService } from "./sql-service.mjs";

const escape = (text) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll('"', "&quot;")
    .replaceAll(">", "&gt;");

const commands = new Map(
  [
    ...readFileSync("../docs/cli.md", "utf8").matchAll(
      /^\| \[`clickbox (\w+)`\].*?\| (.*?) \|$/gm,
    ),
  ].map(([, command, purpose]) => [command, purpose]),
);
const shell = {
  npm: "Node.js package manager",
  npx: "Run a package executable",
  node: "Run JavaScript or TypeScript with Node.js",
  export: "Set an environment variable for this shell and its child processes",
  clickbox: "Clickbox command-line interface",
  tsrs: "Type-check the project with TypeScript",
  CLICKBOX_URL: "ClickHouse HTTP connection URL",
  CLICKBOX_SCHEMA: "Path to a saved schema for offline analysis",
  CLICKBOX_JOIN_USE_NULLS: "Set join_use_nulls for analysis and SQL imports",
};
const sqlTerms = {
  CREATE: "Create a database object",
  ALTER: "Change the definition of a database object",
  INSERT: "Write rows into a table",
  SELECT: "Choose the expressions returned by the query",
  FROM: "Source table or table function",
  WHERE: "Filter rows before grouping",
  FORMAT: "Input or output data format",
  RowBinaryWithNamesAndTypes:
    "Binary rows with a header of column names and types",
  UInt32: "UInt32 → number",
  UInt64: "UInt64 → bigint",
  String: "String → string",
};
function references(text, lang) {
  const hints = [];
  for (const match of text.matchAll(/\b\w+\b/g)) {
    const word = match[0];
    const hint =
      lang === "sql" ? sqlTerms[word] : (shell[word] ?? commands.get(word));
    if (typeof hint === "string")
      hints.push({ start: match.index, length: word.length, text: hint });
  }
  return hints;
}

// Highlight first so multiline grammar state survives. Count an escaped entity
// as one UTF-16 unit when matching the analyzer's source offsets.
export function highlight(text, lang, hints = []) {
  if (lang === "sh" || lang === "sql")
    hints = [...references(text, lang), ...hints];
  const html = hljs.highlight(text, {
    language: hljs.getLanguage(lang) ? lang : "plaintext",
  }).value;
  if (!hints.length) return html;
  const byStart = new Map(hints.map((h) => [h.start, h]));
  let offset = 0;
  return html.replace(/<[^>]+>|[^<]+/g, (part) => {
    if (part.startsWith("<")) return part;
    const chars = part.match(/&[^;]+;|./gs);
    let result = "";
    for (let i = 0; i < chars.length;) {
      const hint = byStart.get(offset);
      const size = hint?.length || 1;
      if (hint && i + size <= chars.length) {
        result += `<span data-hint="${escape(hint.text)}">${chars.slice(i, i + size).join("")}</span>`;
        i += size;
        offset += size;
      } else {
        result += chars[i++];
        offset++;
      }
    }
    return result;
  });
}

export async function prepareSnippets(pages, examples) {
  const m = await mapper();
  const service = await sqlService();
  const rendered = new Map();
  const declarations = new Map();
  async function declaration(sql) {
    if (!declarations.has(sql)) {
      const { text, diagnostics } = await m.transform(sql);
      if (diagnostics?.length) throw Error(diagnostics[0].messageText);
      declarations.set(sql, text);
    }
    return declarations.get(sql);
  }
  try {
    const guides = pages.map(([, , , , markdown]) =>
      [...(markdown || "").matchAll(/^```([^\n]*)\n([\s\S]*?)\n```$/gm)].map(
        ([, lang, text]) => ({ lang, text: text.trimEnd() }),
      ),
    );
    const events = guides[
      pages.findIndex(([id]) => id === "getting-started")
    ].find((t) => t.lang === "sql Run" && t.text.startsWith("SELECT")).text;
    for (const tokens of [...guides, ...examples]) {
      let sql = events;
      for (const { text, lang: info } of tokens) {
        const lang = info?.split(" ")[0];
        if (lang === "sql") {
          sql = text;
          const hints = await service.query(text, "hover");
          if (text.includes("FORMAT RowBinaryWithNamesAndTypes")) {
            const contract = await declaration(text);
            for (const [, type, name, tsType] of contract.matchAll(
              /ClickHouse (.*?) \*\/\s*"(\w+)": ([^;]+);/g,
            )) {
              const start = text.search(new RegExp("\\b" + name + "\\b"));
              if (start >= 0)
                hints.push({
                  start,
                  length: name.length,
                  text: name + " · " + type + " → " + tsType,
                });
            }
          }
          rendered.set(text, highlight(text, lang, hints));
        }
        if (lang === "json") {
          const prefix = "const config = ";
          // Twoslash visits identifiers. Blank out the quotes around JSON
          // property names without moving their offsets in the source.
          const object = text.replace(/"(\w+)"(?=\s*:)/g, " $1 ");
          const { hovers } = workspaceTwoslash(prefix + object, "ts");
          rendered.set(
            text,
            highlight(
              text,
              lang,
              hovers
                .filter((h) => h.start >= prefix.length)
                .map((h) => ({ ...h, start: h.start - prefix.length })),
            ),
          );
        }
        if (lang === "sh" || info === "text Usage")
          rendered.set(text, highlight(text, "sh"));
        if (lang !== "ts" && lang !== "js") continue;
        const file = text.match(/from "(.+?\.sql)"/)?.[1];
        const extraFiles = {
          "context.d.ts":
            'declare const client: import("@clickhouse/client").ClickHouseClient;\ndeclare const events: typeof import("./queries/events.sql").default;',
          "queries/events.sql.ts": await declaration(events),
        };
        if (file && file !== "./queries/events.sql") {
          // The benchmark guide only specifies the parameter contract.
          if (file === "../queries/retention.sql")
            extraFiles["retention.d.ts"] =
              'declare module "*/retention.sql" { const q: import("clickbox").Query<{workspaceId: bigint}, Record<string, unknown>>; export default q; }';
          else
            extraFiles[file.replace(/^\.\//, "") + ".ts"] =
              await declaration(sql);
        }
        const { hovers } = workspaceTwoslash(text, "ts", { extraFiles });
        for (const hover of hovers) {
          if (hover.docs?.startsWith("ClickHouse "))
            hover.text += "\n" + hover.docs;
        }
        const types = (
          file
            ? (extraFiles[file.replace(/^\.\//, "") + ".ts"] ?? "")
            : extraFiles["queries/events.sql.ts"]
        )
          .replace(/\/\*\*.*?\*\//g, "")
          .replace(/\s+/g, " ");
        for (const h of hovers) {
          for (const [, name, shape] of types.matchAll(
            /type (Row|Params) = (\{.*?\});/g,
          )) {
            if (new RegExp("\\b" + name + "\\b").test(h.text))
              h.text += "\n\ntype " + name + " = " + shape;
          }
        }
        rendered.set(text, highlight(text, lang, hovers));
      }
    }
    const install =
      "npm install -D clickbox-cli\nnpx clickbox check --live queries";
    rendered.set(install, highlight(install, "sh"));
    return rendered;
  } finally {
    service.close();
    m.close();
  }
}
