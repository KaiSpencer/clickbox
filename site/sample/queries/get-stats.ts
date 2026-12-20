import getStats from "./get-stats.sql";

const stats = await getStats.run(client, { workspaceId: 7n });
const lines = stats.map((stat) => stat.name + ": " + stat.total);
