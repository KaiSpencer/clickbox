import { createClient } from "@clickhouse/client";
import { insert } from "clickbox";

// Adds one row and never closes the writer. The argument picks how it ends.
const client = createClient({ url: process.env.CLICKBOX_URL! });
const writer = insert("t", ["id"]).writer(client, {
  maxWaitMs: 200,
  onBatchFailed: (failure) => console.error(failure),
});
const [, , id, ending] = process.argv;
await writer.add({ id: BigInt(id!) });
if (ending === "exit") process.exit();
if (ending === "signal") {
  process.once("SIGTERM", async () => {
    await writer.close(AbortSignal.timeout(5_000));
    process.exit();
  });
  process.kill(process.pid, "SIGTERM");
}
