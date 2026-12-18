import { appendFileSync } from "node:fs";
import { join } from "node:path";
import * as Tracer from "effect/Tracer";
import type * as Exit from "effect/Exit";

// TypeScript owns the mapper process and may terminate it without shutdown.
// Flush completed request trees together. Stdout belongs to JSON-RPC.
export function mapperTracer(directory: string) {
  const file = join(directory, process.pid + ".jsonl");
  const pending: object[] = [];
  class ProfileSpan extends Tracer.NativeSpan {
    override end(time: bigint, exit: Exit.Exit<unknown, unknown>) {
      super.end(time, exit);
      const parent =
        this.parent._tag === "Some" ? this.parent.value.spanId : undefined;
      // Span arguments and errors may contain SQL, credentials or seed data.
      pending.push({
        name: this.name,
        cat: "effect",
        ph: "X",
        pid: process.pid,
        tid: 0,
        ts: Number(this.startTime / 1000n),
        dur: Number(time - this.startTime) / 1000,
        args: {
          span: this.spanId,
          parent,
          worker: process.env.CLICKBOX_TRACE_WORKER,
        },
      });
      if (!parent) {
        appendFileSync(file, JSON.stringify(pending) + "\n");
        pending.length = 0;
      }
    }
  }
  return Tracer.make({ span: (options) => new ProfileSpan(options) });
}
