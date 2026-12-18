import { context, propagation, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import {
  TracerProvider,
  SimpleSpanProcessor,
  InMemorySpanExporter,
} from "@opentelemetry/sdk-trace";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

// TypeScript passes the originating fork identity through to the mapper.
process.env.CLICKBOX_TRACE_WORKER = String(process.pid);
const spans = new InMemorySpanExporter();
const provider = new TracerProvider({
  spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
});
trace.setGlobalTracerProvider(provider);
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
propagation.setGlobalPropagator(new W3CTraceContextPropagator());
const micros = ([s, ns]: [number, number]) => s * 1e6 + Math.round(ns / 1000);

export default {
  async shutdown() {
    await provider.forceFlush();
    // Keep only timing metadata. Never copy raw exception events or environment variables.
    const events = spans.getFinishedSpans().map((s) => ({
      name: s.name,
      ph: "X",
      pid: process.pid,
      tid: 0,
      ts: micros(s.startTime),
      dur: micros(s.duration),
      args: {
        span: s.spanContext().spanId,
        parent: s.parentSpanContext?.spanId,
        ...Object.fromEntries(
          Object.entries(s.attributes).filter(
            ([key]) => key.startsWith("vitest.") && key.endsWith(".name"),
          ),
        ),
      },
    }));
    writeFileSync(
      join(process.env.CLICKBOX_TRACE_DIR!, process.pid + ".json"),
      JSON.stringify(events),
    );
    await provider.shutdown();
  },
};
