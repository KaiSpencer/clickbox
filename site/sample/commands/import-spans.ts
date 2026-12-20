import importSpans from "./import-spans.sql";

await importSpans.insert(client, [
  {
    trace_id: "ef56",
    service: "api",
    duration_ms: 84,
    attributes: [["environment", "prod"]],
  },
]);
