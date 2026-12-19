import { examples, wireExamples } from "./expected.ts";
import { readFileSync, globSync } from "node:fs";
import { resolve, basename } from "node:path";
import { bindings } from "./bindings.ts";
const read = (path: string) =>
  readFileSync(resolve(import.meta.dirname, path), "utf8")
    .replaceAll("\r\n", "\n")
    .trim();
const paths = (pattern: string) =>
  globSync(pattern, { cwd: import.meta.dirname }).sort();
const contracts: Record<string, Record<string, string>> = JSON.parse(
  read("columns.json"),
);
export const ddl = [
  ...read("schema.sql").split(/;\n\n/),
  ...paths("../migrations/*_{analytics,billing,observability}/*.sql").map(read),
];
export const seeds = read("seed.sql").split(/;\n\n/);
type Ordering = "ordered" | "unordered" | "ties";
function workload(path: string) {
  const group = basename(path, ".sql");
  const [prefix, ...blocks] = read(path).split(/^-- case /m);
  if (prefix || !blocks.length) throw Error("Missing case header in " + path);
  return blocks.map((block) => {
    const [header, ...lines] = block.split("\n");
    const [name, order, tieKey, ...extra] = header!.trim().split(/\s+/);
    const sql = lines.join("\n").trim();
    if (
      !name ||
      !/^[-\w]+$/.test(name) ||
      !sql ||
      extra.length ||
      Boolean(tieKey) !== (order === "ties") ||
      !(order === "ordered" || order === "unordered" || order === "ties")
    )
      throw Error("Invalid case in " + path + ": " + header);
    return { name, group, tieKey, order: order as Ordering, sql };
  });
}
const fixtures = [
  ...paths("workloads/*.sql").flatMap(workload),
  ...paths("../queries/{analytics,billing,observability}/*.sql").map(
    (path) => ({
      name: basename(path, ".sql"),
      group: "examples",
      tieKey: undefined,
      order:
        basename(path) === "invoice.sql"
          ? ("unordered" as const)
          : ("ordered" as const),
      sql: read(path),
    }),
  ),
];
const ids = new Set<string>();
export const cases = fixtures.map((fixture) => {
  const { name } = fixture;
  if (ids.has(name)) throw Error("Duplicate case " + name);
  ids.add(name);
  const { inputs = {}, params = {}, native = params } = bindings[name] ?? {};
  const columns = contracts[name];
  if (!columns || (fixture.tieKey && !Object.hasOwn(columns, fixture.tieKey)))
    throw Error("Missing contract or sort key " + name);
  if (Object.keys(inputs).sort().join() !== Object.keys(params).sort().join())
    throw Error("Bindings mismatch " + name);
  // chDB 26.11 preserves subsecond precision for this interval, unlike 26.3 and 26.8.
  const offline =
    name === "dashboard-time-series"
      ? { ...columns, time: "DateTime64(9)" }
      : columns;
  return {
    ...fixture,
    example: examples[name],
    wireExample: wireExamples[name],
    params,
    native,
    columns,
    offline,
    inputs,
  };
});
for (const name of [
  ...Object.keys(bindings),
  ...Object.keys(contracts),
  ...Object.keys(examples),
  ...Object.keys(wireExamples),
])
  if (!ids.has(name)) throw Error("Orphan contract or bindings " + name);

// DESCRIBE pretty-prints named tuples. JSON metadata uses a single line.
export function description(columns: Record<string, string>) {
  return Object.fromEntries(
    Object.entries(columns).map(([k, v]) => [
      k,
      v.replaceAll(/\n +/g, " ").replaceAll("( ", "("),
    ]),
  );
}
