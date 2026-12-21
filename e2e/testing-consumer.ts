import { createTestServer, assertEquivalent } from "clickbox/testing";
import events from "./commands/insert-events.sql";
import counts from "./queries/count-events.sql";

// Run from the installed packages with the Effect import guard active.
process.env.CLICKBOX_URL = "http://127.0.0.1:1";
await using server = await createTestServer();
await using db = await server.database({
  schema: [
    "CREATE TABLE events (id UInt64, workspace_id UInt64, name String) ENGINE = Memory",
  ],
});
await db.insert(events, [{ id: 1n, workspace_id: 42n, name: "created" }]);
assertEquivalent(await db.query(counts, { workspaceId: 42n }), [{ total: 1n }]);

await using managed = await server.database({
  migrations: "./testing/migrations",
  through: "20261218090000_events",
});
await managed.seed([new URL("./testing/history.sql", import.meta.url)]);
await managed.migrate("20261218090100_counts");
await managed.backfill("counts");
await managed.migrate();
