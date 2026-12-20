import insertEvent from "./insert-event.sql";

await insertEvent.execute(client, { id: 7n, workspaceId: 7n, name: "sent" });
