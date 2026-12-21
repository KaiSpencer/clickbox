import { Effect } from "effect";

type Project = {
  files: Record<string, string>;
  rename?: string[];
  noRename?: boolean;
  rewrite?: boolean;
  destructive?: boolean;
  preview?: boolean;
};
export type Request =
  | { action: "state" }
  | ({ action: "impact" } & Project)
  | { action: "annotate"; code: string; declaration: string }
  | { action: "batch"; sql: string; restart?: boolean }
  | { action: "run"; sql: string; bindings: Record<string, string> }
  | { sql: string; code?: string }
  | { sql: string; method: "hover" | "completion"; at: number };

type Reply = { status: string } | { id: number; value: unknown };
type Resume = (result: Effect.Effect<unknown, Error>) => void;

// One connection per page. Requests can queue during startup. A failed worker
// cannot deliver a delayed request to its replacement.
export const makeClient = (
  create: () => Worker,
  status: (text: string) => void,
) => {
  let worker: Worker | undefined;
  let sequence = 0;
  let listening = false;
  const queued = new Map<number, Request>();
  const pending = new Map<number, Resume>();
  const stop = () => {
    worker?.terminate();
    worker = undefined;
    listening = false;
    queued.clear();
    for (const resume of pending.values())
      resume(Effect.fail(new Error("Editor unavailable")));
    pending.clear();
  };
  const request = (payload: Request) =>
    Effect.callback<unknown, Error>((resume) => {
      if (!worker) {
        const current = create();
        worker = current;
        current.onmessage = ({ data }: MessageEvent<Reply>) => {
          if (current !== worker) return;
          if ("status" in data) {
            // Module workers can receive messages before top-level imports settle.
            // The first progress event confirms the worker installed its handler.
            if (!listening) {
              listening = true;
              for (const [id, request] of queued)
                current.postMessage({ id, ...request });
              queued.clear();
            }
            return status(data.status);
          }
          pending.get(data.id)?.(Effect.succeed(data.value));
          pending.delete(data.id);
        };
        current.onerror = current.onmessageerror = () => {
          if (worker === current) stop();
        };
      }
      const id = ++sequence;
      pending.set(id, resume);
      if (listening) worker.postMessage({ id, ...payload });
      else queued.set(id, payload);
      return Effect.sync(() => {
        pending.delete(id);
        queued.delete(id);
      });
    });
  return { request, stop };
};
declare global {
  interface Window {
    demoRequest: (payload: Request, signal?: AbortSignal) => Promise<unknown>;
    engineStatus?: (text: string) => void;
  }
}
// One worker per document, including visits through the client router.
export function connect() {
  if (typeof window.demoRequest === "function") return;
  const client = makeClient(
    () => new Worker("/worker.js", { type: "module" }),
    (text) => window.engineStatus?.(text),
  );
  window.demoRequest = (payload, signal) =>
    Effect.runPromise(client.request(payload), signal ? { signal } : undefined);
}
