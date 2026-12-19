import assert from "node:assert/strict";
import { createClient } from "@clickhouse/client";
import { ClickHouse } from "@clickbox/effect";
import { Effect, Stream, Schema } from "effect";
import insertEvents from "./commands/insert-events.sql";
import insertEvent from "./commands/insert-event.sql";
import count from "./queries/count-events.sql";
import getEvents from "./queries/get_events.sql";

const client = createClient({ url: process.env.CLICKBOX_URL! });
const args = { workspaceId: 9007199254740993n };
try {
  await assert.rejects(getEvents.run(client, args, AbortSignal.abort()), {
    name: "AbortError",
  });
  await assert.rejects(getEvents.run(client, { workspaceId: -1n }), TypeError);
  const rows = await getEvents.run(client, args);
  assert.deepEqual(rows, [{ id: args.workspaceId, name: "delivered" }]);
  assert.deepEqual(await Array.fromAsync(getEvents.stream(client, args)), rows);
  const program = Effect.gen(function* () {
    const db = yield* ClickHouse;
    const workspace = { workspaceId: 101n };
    const [before] = yield* db.query(count, workspace);
    const event = { ...workspace, id: 9007199254740993n, name: "queued" };
    const invalid = yield* Effect.flip(
      db.execute(insertEvent, { ...event, id: -1n }),
    );
    assert.equal(invalid._tag, "InvalidParameter");
    yield* db.insert(insertEvents, [
      { id: 1n, workspace_id: 101n, name: "bulk" },
      { id: 2n, workspace_id: 101n, name: "bulk" },
    ]);
    yield* db.execute(insertEvent, event);
    assert.deepEqual(yield* db.query(count, workspace), [
      { total: before!.total + 3n },
    ]);
    const { Row, Params } = yield* db.describe(getEvents);
    assert(Schema.is(Params)(args));
    assert(!Schema.is(Params)({ workspaceId: -1n }));
    assert(Schema.is(Row)(rows[0]));
    assert(!Schema.is(Row)({ id: 1, name: "bad" }));
    const failure = yield* Effect.flip(
      db.query(getEvents, { workspaceId: -1n }),
    );
    assert.equal(failure._tag, "InvalidParameter");
    const streamed = yield* Stream.runCollect(db.stream(getEvents, args));
    assert.deepEqual(streamed, rows);
    return yield* db.query(getEvents, args);
  });
  assert.deepEqual(
    await Effect.runPromise(
      program.pipe(Effect.provide(ClickHouse.layer(client))),
    ),
    rows,
  );
  assert.deepEqual(await getEvents.run(client, { workspaceId: 0n }), []);
} finally {
  await client.close();
}
