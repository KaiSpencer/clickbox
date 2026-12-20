import recordSpan from "./record-span.sql";

await recordSpan.execute(client, {
  traceId: "ef56",
  service: "api",
  durationMs: 84,
});
