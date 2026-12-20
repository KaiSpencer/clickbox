import { globSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const sample = fileURLToPath(new URL("./", import.meta.url));
const e2e = fileURLToPath(new URL("../../e2e/", import.meta.url));
// E2E fixtures shown in the playground beside the sample additions.
export const saved = [
  "commands/insert-event.sql",
  "commands/insert-events.sql",
  "queries/billing/daily-usage.sql",
  "queries/billing/invoice.sql",
  "queries/billing/top-consumers.sql",
  "queries/get-stats.sql",
  "queries/get_events.sql",
  "queries/observability/error-rate.sql",
  "queries/observability/latency-percentiles.sql",
  "queries/observability/slow-traces.sql",
];
const read = (root, path) => readFileSync(join(root, path), "utf8");
const glob = (root, pattern) =>
  globSync(pattern, { cwd: root }).map((p) => p.replaceAll("\\", "/"));

// Migration history, one schema file per object, saved SQL and its callers.
export function sampleProject() {
  const migrations = [e2e, sample]
    .flatMap((root) =>
      glob(root, "migrations/*/*.sql").map((path) => ({
        path: path.slice("migrations/".length),
        sql: read(root, path),
      })),
    )
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  const files = {};
  for (const { sql } of migrations) {
    const target = /^\s*CREATE\s+(?:TABLE|MATERIALIZED\s+VIEW)\s+(\w+)/i.exec(
      sql,
    )?.[1];
    if (target) files["schema/" + target + ".sql"] = sql;
  }
  for (const path of saved) files[path] = read(e2e, path);
  for (const pattern of ["queries/**/*.sql", "commands/**/*.sql", "**/*.ts"])
    for (const path of glob(sample, pattern)) files[path] = read(sample, path);
  return {
    migrations,
    files: Object.fromEntries(Object.entries(files).sort()),
  };
}

// Lay the project out as `clickbox check` and `migrate generate` expect.
export function writeProject(dir, { migrations, files }) {
  const write = (path, text) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  for (const { path, sql } of migrations) write("migrations/" + path, sql);
  for (const [path, text] of Object.entries(files)) write(path, text);
  write(
    "tsconfig.json",
    JSON.stringify({
      contentMappers: [{ package: "clickbox-cli", extensions: [".sql"] }],
      include: Object.keys(files).filter(
        (p) => p.endsWith(".sql") && !p.startsWith("schema/"),
      ),
    }),
  );
}
