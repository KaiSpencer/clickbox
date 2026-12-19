import assert from "node:assert/strict";
import { createClient } from "@clickhouse/client";
import invoice from "../queries/billing/invoice.sql";
import dailyUsage from "../queries/billing/daily-usage.sql";
import topConsumers from "../queries/billing/top-consumers.sql";

const client = createClient({ url: process.env.CLICKBOX_URL! });
try {
  await client.command({
    query: `INSERT INTO usage_events VALUES
    (1, 'api', '2026-01-01 00:00:00', 3, 0.0025, true),
    (1, 'jobs', '2026-01-01 12:00:00', 5, 1.0000, false),
    (1, 'api', '2026-01-03 23:59:59', 2, 0.1000, true),
    (1, 'web', '2026-01-04 00:00:00', 1, 1.0000, true),
    (2, 'web', '2026-01-01 12:00:00', 99, 1.0000, true)`,
  });
  const period = { accountId: 1n, start: "2026-01-01", end: "2026-01-04" };
  assert.deepEqual(await invoice.run(client, period), [{ amount: "0.2075" }]);
  assert.deepEqual(await dailyUsage.run(client, period), [
    { day: "2026-01-01", total: 8n },
    { day: "2026-01-02", total: 0n },
    { day: "2026-01-03", total: 2n },
  ]);
  assert.deepEqual(
    await topConsumers.run(client, { accountId: 1n, limit: 2 }),
    [
      { consumer: "api", total: 5n, position: 1n },
      { consumer: "jobs", total: 5n, position: 1n },
    ],
  );
} finally {
  await client.close();
}
