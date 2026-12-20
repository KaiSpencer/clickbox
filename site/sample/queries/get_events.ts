import getEvents from "./get_events.sql";

const events = await getEvents.run(client, { workspaceId: 7n });
const names = events.map((event) => event.name.toUpperCase());
