import invoice from "./invoice.sql";

const [bill] = await invoice.run(client, {
  accountId: 42n,
  start: "2026-12-01",
  end: "2027-01-01",
});
const amount = bill?.amount;
