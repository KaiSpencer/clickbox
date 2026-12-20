import slowTraces from "./slow-traces.sql";

const traces = await slowTraces.run(client, {
  environment: "prod",
  thresholdMs: 500,
});
const slowest = traces.map((trace) => trace.slowest_ms);
