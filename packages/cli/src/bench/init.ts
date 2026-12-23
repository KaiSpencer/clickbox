import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { parseSql } from "@clickbox/core/parser";
import { inspectQuery } from "@clickbox/analyzer/query";
import { database } from "@clickbox/core/benchmark";
import { migrationStatements } from "@clickbox/core/lexer";
import {
  DefinitionName,
  DefinitionText,
  definitionText,
  unmarked,
} from "@clickbox/core/exact";
import { refusal } from "@clickbox/migrations/encoding";
import { sqlText } from "../fixtures.ts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { snapshot } from "./workload.ts";

export const workflow = `name: Clickbox Bench
on: pull_request
permissions:
  contents: read
  pull-requests: write
concurrency:
  group: clickbox-bench-\${{ github.event.pull_request.number }}
  cancel-in-progress: true
jobs:
  bench:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
        with:
          ref: \${{ github.event.pull_request.head.sha }}
          fetch-depth: 0
          persist-credentials: false
      - uses: actions/setup-node@v6
        with:
          node-version: 24
      - run: npm ci
      - run: npx clickbox bench --html bench.html
        env:
          GITHUB_TOKEN: \${{ github.event.pull_request.head.repo.full_name == github.repository && github.token || '' }}
      - uses: actions/upload-artifact@v4
        if: always() && hashFiles('bench.html') != ''
        with:
          name: clickbox-bench
          path: bench.html
`;
const columnRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ name: DefinitionName, type: DefinitionText })),
);
function write(path: string, source: string) {
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) return console.log("Keeping", path);
  writeFileSync(path, source, { flag: "wx" });
  console.log("Created", path);
}

function tables(node: unknown, names = new Set<string>()) {
  if (typeof node === "object" && node) {
    if (
      "type" in node &&
      node.type === "TableIdentifier" &&
      "name" in node &&
      typeof node.name === "string" &&
      /^[a-z_]\w*$/i.test(node.name)
    )
      names.add(node.name);
    for (const value of Object.values(node)) tables(value, names);
  }
  return names;
}
function sample(type: string) {
  if (/^U?Int(64|128|256)$/.test(type)) return "1n";
  if (/^(U?Int|Float)/.test(type)) return "1";
  if (type === "Bool") return "true";
  if (type.startsWith("DateTime")) return '"2026-01-01 00:00:00"';
  if (type.startsWith("Date")) return '"2026-01-01"';
  if (type === "String") return '"sample"';
  return undefined;
}
function expression(type: string) {
  const inner = type.replace(/^(?:LowCardinality|Nullable)\((.+)\)$/, "$1");
  if (inner.startsWith("DateTime"))
    return "toDateTime('2026-01-01', 'UTC') + number";
  if (inner.startsWith("Date")) return "toDate('2026-01-01') + number % 28";
  if (inner === "String")
    return "if(number % 2, 'sample', toString(number % 100))";
  if (inner === "Bool") return "number % 2";
  if (/^(U?Int|Float|Decimal)/.test(inner)) return "number % 100";
  return "defaultValueOfTypeName('" + type.replaceAll("'", "''") + "')";
}
export const init = (
  root: string,
  dir: string,
  schema: string,
  files: string[],
  github: boolean,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const target = join(dir, "example.bench.ts");
      if (!existsSync(target)) {
        const { ddl, strays } = snapshot(root, schema, []);
        const refused = refusal(strays);
        if (refused) return yield* refused;
        const db = yield* database;
        yield* db.cmd("default", "CREATE DATABASE sandbox");
        for (const file of ddl)
          for (const stmt of yield* migrationStatements(file))
            yield* db.cmd("sandbox", stmt);
        for (const file of files) {
          const sql = sqlText(file, readFileSync(file));
          const parsed = yield* Effect.result(parseSql(sql));
          if (parsed._tag === "Failure") continue;
          const tree = parsed.success;
          const inspected = yield* Effect.result(
            Effect.try(() => inspectQuery(sql, tree)),
          );
          if (
            inspected._tag === "Failure" ||
            inspected.success.kind !== "query"
          )
            continue;
          const params = Object.entries(inspected.success.params);
          if (params.some(([, type]) => sample(type) === undefined)) continue;
          const lines = [];
          for (const name of tables(tree)) {
            const columns = yield* columnRows(
              yield* db.rows(
                `SELECT ${definitionText("c.name")} AS name,${definitionText("c.type")} AS type FROM system.columns AS c WHERE database='sandbox' AND table={table:String} AND default_kind NOT IN ('MATERIALIZED','ALIAS','EPHEMERAL') ORDER BY position`,
                { table: name },
              ),
            );
            if (!columns.length) continue;
            if (columns.some((c) => unmarked(c.name) !== c.name))
              throw Error(
                `A column name of ${name} contains bytes that are not UTF-8, which a fixture cannot name. Add a .bench.ts workload manually.`,
              );
            write(
              join(dir, name + ".sql"),
              "-- Replace sample distributions with representative values.\nSELECT\n  " +
                columns
                  .map(
                    (c) => expression(c.type) + " AS " + JSON.stringify(c.name),
                  )
                  .join(",\n  ") +
                "\nFROM numbers({offset:UInt64}, {size:UInt64})\n",
            );
            lines.push('  fixture("' + name + '", "./' + name + '.sql"),');
          }
          const path = relative(dir, file).split(sep).join("/");
          write(
            target,
            [
              'import { bench, fixture } from "clickbox/bench";',
              "import query from " +
                JSON.stringify(path.startsWith(".") ? path : "./" + path) +
                ";",
              "",
              "export default [",
              ...lines,
              "  bench(" +
                JSON.stringify(basename(file)) +
                ", query, { " +
                params
                  .map(([k, t]) => JSON.stringify(k) + ": " + sample(t))
                  .join(", ") +
                " }),",
              "];",
              "",
            ].join("\n"),
          );
          break;
        }
        if (!existsSync(target))
          throw Error(
            "No supported SELECT found. Add a .bench.ts workload manually.",
          );
      }
      if (github)
        write(join(root, ".github/workflows/clickbox-bench.yml"), workflow);
      console.log(
        "Review sample parameters and fixture distributions, then run npx clickbox bench.",
      );
    }),
  );
