import { createClient } from "@clickhouse/client";
import assert from "node:assert/strict";
import getEvents from "./queries/get_events.sql";

const client = createClient({ url: process.env.CLICKBOX_URL! });
try {
  const rows = await getEvents.run(client, { workspaceId: 42n });
  assert.deepEqual(rows, [{ id: 2n, name: "failed" }]);
  const args = { workspaceId: 9007199254740993n };
  const expected = [{ id: args.workspaceId, name: "delivered" }];
  assert.deepEqual(await getEvents.run(client, args), expected);
  assert.deepEqual(
    await Array.fromAsync(getEvents.stream(client, args)),
    expected,
  );
  await assert.rejects(getEvents.run(client, { workspaceId: -1n }), {
    _tag: "InvalidParameter",
  });
  await assert.rejects(getEvents.run(client, args, AbortSignal.abort()), {
    name: "AbortError",
  });
  assert.deepEqual(await getEvents.run(client, { workspaceId: 0n }), []);
} finally {
  await client.close();
}
