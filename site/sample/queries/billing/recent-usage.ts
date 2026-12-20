import recentUsage from "./recent-usage.sql";

const usage = await recentUsage.run(client, { accountId: 42n, limit: 20 });
const units = usage.map((event) => event.units);
