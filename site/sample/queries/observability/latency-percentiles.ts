import latencyPercentiles from "./latency-percentiles.sql";

const latencies = await latencyPercentiles.run(client, { environment: "prod" });
const medians = latencies.map((latency) => latency.latency_ms[0]);
