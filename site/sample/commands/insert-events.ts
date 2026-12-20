import insertEvents from "./insert-events.sql";

await insertEvents.insert(client, [
  { id: 8n, workspace_id: 7n, name: "queued" },
]);
