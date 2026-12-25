import { execFileSync } from "node:child_process";
import { createClient, type ClickHouseClient } from "@clickhouse/client";
import { journalColumns } from "@clickbox/migrations/journal";
import range from "../compatibility.json" with { type: "json" };
import { series } from "../scripts/server-series.ts";

export const serverUrl =
  "http://default:clickbox@127.0.0.1:" +
  (process.env.CLICKBOX_E2E_PORT || "18123");

// Test databases and users carry their UTC creation time so a sweep can read
// their age.
const stampedName = (prefix: string, now: Date) =>
  prefix +
  now.toISOString().replace(/\D/g, "").slice(0, 14) +
  "_" +
  crypto.randomUUID().replaceAll("-", "").slice(0, 20);
export const databaseName = (now = new Date()) => stampedName("cb_", now);
export const userName = (now = new Date()) => stampedName("cb_u_", now);
const stampedDatabase =
  /^cb_(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})_[0-9a-f]{20}$/;
const stampedUser =
  /^cb_u_(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})_[0-9a-f]{20}$/;
const unstamped = "^cb_[0-9a-f]{32}$";
const maxAge = 24 * 60 * 60 * 1000;
const expired = (pattern: RegExp, now: number) => (name: string) => {
  const parts = pattern.exec(name)?.slice(1).map(Number);
  if (!parts) return false;
  const [year, month, day, hour, minute, second] = parts as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  return now - Date.UTC(year, month - 1, day, hour, minute, second) > maxAge;
};

const rows = async <T>(
  client: ClickHouseClient,
  query: string,
  query_params?: Record<string, unknown>,
) =>
  (
    await client.query({ query, query_params, format: "JSONEachRow" })
  ).json<T>();

// Compose recreates a container when its image changes. Fail rather than test
// another release than the one this run names. Tags like "head" have no series.
async function checkVersion(client: ClickHouseClient) {
  const image = process.env.CLICKBOX_E2E_IMAGE;
  const tag = image ? image.split("@")[0]!.split(":")[1] : range.reference;
  const expected = tag && series(tag);
  const [row] = await rows<{ version: string }>(
    client,
    "SELECT version() AS version",
  );
  if (expected && series(row!.version) !== expected)
    throw new Error(
      `Expected ClickHouse ${tag}, but the test server runs ${row!.version}.`,
    );
  console.log("Testing against ClickHouse " + row!.version);
}

// Every test, run and checkout shares these server-wide journals. A table left
// by an older build keeps its layout because prepare never alters it.
async function checkJournals(client: ClickHouseClient, managed: boolean) {
  const reset = managed || process.env.CLICKBOX_E2E_RESET_JOURNAL === "1";
  const expected = journalColumns.project.map(([name]) => name);
  const stale: string[] = [];
  for (const table of ["migrations", "backfills"]) {
    const found = (
      await rows<{ name: string }>(
        client,
        "SELECT name FROM system.columns WHERE database='clickbox' AND table={table:String} ORDER BY position",
        { table },
      )
    ).map((row) => row.name);
    if (!found.length || found.join() === expected.join()) continue;
    const name = "clickbox." + table;
    if (reset) {
      await client.command({ query: "DROP TABLE " + name + " SYNC" });
      console.log(
        `Reset ${name}: dropped a ${found.length}-column journal from an older build.`,
      );
    } else
      stale.push(
        `${name} has an outdated layout.\n  found:    ${found.join(", ")}\n  expected: ${expected.join(", ")}`,
      );
  }
  if (stale.length)
    throw new Error(
      stale.join("\n") +
        "\nSet CLICKBOX_E2E_RESET_JOURNAL=1 to drop the outdated journal tables and their history before the run.",
    );
}

// Interrupted runs can leak databases and users. Only sweep the Compose server.
async function sweepDatabases(client: ClickHouseClient) {
  const now = Date.now();
  const old = (
    await rows<{ name: string }>(
      client,
      "SELECT name FROM system.databases WHERE startsWith(name, 'cb_')",
    )
  )
    .map((row) => row.name)
    .filter(expired(stampedDatabase, now));
  // Older names have no timestamp. An empty one may belong to a run that just
  // started on an older branch, so only drop databases whose tables are all old.
  for (const row of await rows<{ database: string }>(
    client,
    "SELECT database FROM system.tables WHERE match(database, {pattern:String}) GROUP BY database HAVING max(metadata_modification_time) < now() - INTERVAL 1 DAY",
    { pattern: unstamped },
  ))
    old.push(row.database);
  for (const name of old)
    await client.command({
      query: "DROP DATABASE IF EXISTS " + name + " SYNC",
    });
  if (old.length)
    console.log(`Dropped test databases older than 24 hours: ${old.length}.`);
}

export async function dropUser(client: ClickHouseClient, name: string) {
  try {
    await client.command({ query: "DROP USER IF EXISTS " + name });
  } catch (error) {
    // After CREATE OR REPLACE VIEW, ClickHouse 26.3 to 26.6 count its definer
    // as in use until the server restarts. Later, a view really is left over.
    if ((error as { type?: string }).type !== "HAVE_DEPENDENT_OBJECTS")
      throw error;
    const [server] = await rows<{ version: string }>(
      client,
      "SELECT version() AS version",
    );
    if (!/^26\.[3-6]\./.test(server?.version ?? "")) throw error;
  }
}

async function sweepUsers(client: ClickHouseClient) {
  const old = (
    await rows<{ name: string }>(
      client,
      "SELECT name FROM system.users WHERE startsWith(name, 'cb_u_')",
    )
  )
    .map((row) => row.name)
    .filter(expired(stampedUser, Date.now()));
  for (const name of old) await dropUser(client, name);
  if (old.length)
    console.log(`Dropped test users older than 24 hours: ${old.length}.`);
}

export default async function setup() {
  const external = process.env.CLICKBOX_E2E_URL;
  if (external === undefined)
    try {
      execFileSync(
        "docker",
        ["compose", "-f", "compose.yaml", "up", "-d", "--wait", "clickhouse"],
        {
          cwd: import.meta.dirname,
          stdio: "inherit",
        },
      );
    } catch (cause) {
      throw new Error(
        "Start Docker with Compose or set CLICKBOX_E2E_URL to a disposable server.",
        { cause },
      );
    }
  const client = createClient({ url: external ?? serverUrl });
  try {
    if (external === undefined) await checkVersion(client);
    await checkJournals(client, external === undefined);
    if (external === undefined) {
      await sweepDatabases(client);
      await sweepUsers(client);
    }
  } finally {
    await client.close();
  }
}
