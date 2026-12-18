import { createClient } from "@clickhouse/client";
import assert from "node:assert/strict";
import getEvents from "./queries/get_events.sql";

const client = createClient({ url: process.env.CLICKBOX_URL! });
try {
  const rows = await getEvents.run(client, { workspaceId: 42n });
  assert.deepEqual(rows, [{ id: 2n, name: "failed" }]);
} finally {
  await client.close();
}
