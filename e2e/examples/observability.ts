import assert from "node:assert/strict";
import { createClient } from "@clickhouse/client";
import percentiles from "../queries/observability/latency-percentiles.sql";
import slowTraces from "../queries/observability/slow-traces.sql";
import errorRate from "../queries/observability/error-rate.sql";

const client = createClient({ url: process.env.CLICKBOX_URL! });
try {
  await client.command({
    query: `INSERT INTO spans VALUES
    ('a', 'api', 10, {'environment':'prod', 'status':'ok'}),
    ('b', 'api', 30, {'environment':'prod', 'status':'ok'}),
    ('c', 'api', 500, {'environment':'prod', 'status':'error'}),
    ('c', 'db', 450, {'environment':'prod'}),
    ('d', 'api', 900, {'environment':'dev', 'status':'error'})`,
  });
  const prod = { environment: "prod" };
  assert.deepEqual(await percentiles.run(client, prod), [
    { service: "api", latency_ms: [30, 500] },
    { service: "db", latency_ms: [450, 450] },
  ]);
  assert.deepEqual(
    await slowTraces.run(client, { ...prod, thresholdMs: 450 }),
    [{ trace_id: "c", slowest_ms: 500 }],
  );
  assert.deepEqual(await errorRate.run(client, prod), [
    { service: "api", error_rate: 1 / 3 },
    { service: "db", error_rate: 0 },
  ]);
} finally {
  await client.close();
}
