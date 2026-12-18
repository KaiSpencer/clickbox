import { createClient } from "@clickhouse/client";
import byId from "./queries/by_id.sql";
import { same } from "./compatibility/profile.ts";

const client = createClient({ url: process.env.CLICKBOX_URL! });
try {
  // The bundle carries no expected row schema. A supported type change
  // decodes according to the new wire header, even with stale TS types.
  same(
    await byId.run(client, { id: 0n }),
    [{ id: 0n, bucket: 0n, value: "" }],
    process.argv[2] + " by_id.sql server type drift",
  );
} finally {
  await client.close();
}
