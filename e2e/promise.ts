import { createClient } from "@clickhouse/client";
import assert from "node:assert/strict";
import insertEvents from "./commands/insert-events.sql";
import insertEvent from "./commands/insert-event.sql";
import count from "./queries/count-events.sql";
import getEvents from "./queries/get_events.sql";

const client = createClient({ url: process.env.CLICKBOX_URL! });
try {
  const rows = await getEvents.run(client, { workspaceId: 42n });
  assert.deepEqual(rows, [{ id: 2n, name: "failed" }]);
  const workspace = { workspaceId: 100n };
  const [before] = await count.run(client, workspace);
  const name = "a'\\n\t\n\0🪿'); DROP TABLE events; --";
  const event = { ...workspace, id: 2n ** 64n - 1n, name };
  await assert.rejects(
    insertEvent.execute(client, { ...event, id: 2n ** 64n }),
    { _tag: "InvalidParameter" },
  );
  await assert.rejects(
    insertEvent.execute(client, { ...event, name: "\ud800" }),
    { _tag: "InvalidParameter" },
  );
  await insertEvents.insert(client, [
    { id: 1n, workspace_id: 100n, name },
    { id: 2n, workspace_id: 100n, name },
  ]);
  await insertEvent.execute(client, event);
  assert.deepEqual(await count.run(client, workspace), [
    { total: before!.total + 3n },
  ]);
  assert.deepEqual((await getEvents.run(client, workspace)).at(-1), {
    id: event.id,
    name,
  });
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
