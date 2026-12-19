import assert from "node:assert/strict";
import { createClient } from "@clickhouse/client";
import funnel from "../queries/analytics/funnel.sql";
import retention from "../queries/analytics/retention.sql";
import sessions from "../queries/analytics/sessions.sql";

const client = createClient({ url: process.env.CLICKBOX_URL! });
try {
  await client.command({
    query: `INSERT INTO activity VALUES
    (1, 10, '2026-01-01 09:00:00', 'view'),
    (1, 10, '2026-01-01 09:30:00', 'cart'),
    (1, 10, '2026-01-01 09:45:00', 'purchase'),
    (1, 10, '2026-01-08 12:00:00', 'view'),
    (1, 20, '2026-01-01 09:00:00', 'view'),
    (1, 20, '2026-01-01 09:10:00', 'cart'),
    (1, 20, '2026-01-01 10:01:00', 'purchase'),
    (2, 20, '2026-01-08 12:00:00', 'view')`,
  });
  const workspace = { workspaceId: 1n };
  assert.deepEqual(await funnel.run(client, workspace), [
    { user_id: 10n, step: 3 },
    { user_id: 20n, step: 2 },
  ]);
  assert.deepEqual(await retention.run(client, workspace), [
    { cohort: "2026-01-01", users: 2n, retained: 1n },
  ]);
  assert.deepEqual(await sessions.run(client, workspace), [
    { user_id: 10n, sessions: 2n },
    { user_id: 20n, sessions: 2n },
  ]);
} finally {
  await client.close();
}
