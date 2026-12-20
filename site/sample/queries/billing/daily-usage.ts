import dailyUsage from "./daily-usage.sql";

const days = await dailyUsage.run(client, {
  accountId: 42n,
  start: "2026-12-01",
  end: "2026-12-08",
});
const totals = days.map((day) => day.total);
