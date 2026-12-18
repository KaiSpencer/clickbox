import assert from "node:assert/strict";
import { createClient } from "@clickhouse/client";
import { ClickHouse } from "@clickbox/effect";
import { Effect } from "effect";
import insertEvent from "./commands/insert-event.sql";

const client = createClient({ url: process.env.CLICKBOX_URL! });
try {
  const event = { id: 1n, workspaceId: 42n, name: "denied" };
  await assert.rejects(insertEvent.execute(client, event), {
    _tag: "DatabaseRejected",
  });
  const failure = await Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* ClickHouse;
      return yield* Effect.flip(db.execute(insertEvent, event));
    }).pipe(Effect.provide(ClickHouse.layer(client))),
  );
  assert.equal(failure._tag, "DatabaseRejected");
} finally {
  await client.close();
}
