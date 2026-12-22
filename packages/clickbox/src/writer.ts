import { randomUUID } from "node:crypto";
import { inspect } from "node:util";
import type { RowEncoder } from "./encode.ts";
import {
  BatchFailed,
  FlushFailed,
  InvalidParameter,
  WriterClosed,
} from "./errors.ts";
import { decodeRows } from "./rows.ts";
import type { Value } from "./sql.ts";

export interface WriterOptions<R> {
  /** Send a batch once it holds this many rows. Default 10,000. */
  readonly maxRows?: number;
  /** Send a batch once its encoded rows reach this size. Default 8 MiB. */
  readonly maxBytes?: number;
  /** Send a batch this long after its first row. Default 1,000 ms. */
  readonly maxWaitMs?: number;
  /**
   * Encoded bytes to hold across all unfinished batches, including failed ones
   * until onBatchFailed is done. Calls wait for space once it is full.
   * Default 64 MiB.
   */
  readonly maxBufferedBytes?: number;
  /** Batches to send at the same time. Default 2. */
  readonly maxConcurrentFlushes?: number;
  /**
   * Called once for every batch that fails. The writer never sends it again.
   * Do not await the writer's own methods here. They can be waiting for it.
   */
  onBatchFailed(failure: BatchFailed<R>): void | PromiseLike<void>;
}

export interface Writer<R> extends AsyncDisposable {
  /**
   * Resolves once the rows are checked and buffered. They are not in
   * ClickHouse yet.
   */
  add(rows: R | readonly R[], signal?: AbortSignal): Promise<void>;
  /** Resolves once ClickHouse has confirmed the batch that holds the rows. */
  write(rows: R | readonly R[], signal?: AbortSignal): Promise<void>;
  /** Sends what is buffered and waits for every call made so far. */
  flush(signal?: AbortSignal): Promise<void>;
  /**
   * Refuses new rows, then flushes. Aborting the signal gives up on rows that
   * are still unsent and cancels the requests that are running.
   */
  close(signal?: AbortSignal): Promise<void>;
}

type Row = Record<string, Value>;

// What the writer needs from its insert statement.
export interface Target {
  // The encoder, if the table has already been described.
  ready(): RowEncoder | undefined;
  prepare(signal: AbortSignal): Promise<RowEncoder>;
  send(
    encoder: RowEncoder,
    body: Buffer,
    token: string,
    signal: AbortSignal,
  ): Promise<void>;
}

type Batch = {
  readonly encoder: RowEncoder;
  readonly parts: Buffer[];
  readonly controller: AbortController;
  rows: number;
  bytes: number;
  // Never rejects, so an unobserved failure stays contained.
  readonly settled: PromiseWithResolvers<BatchFailed<Row> | undefined>;
  done: boolean;
  failure?: BatchFailed<Row>;
  // Done, and onBatchFailed has finished with it too.
  released: boolean;
};

// A call whose rows are not in a batch yet.
// `boundary` marks the last call that some flush covers.
type Entry = { done: boolean; boundary: boolean; batch?: Batch };

type Call = { encoder: RowEncoder; body: Buffer; rows: number };
type Waiting = Call & PromiseWithResolvers<Batch> & { signal?: AbortSignal };

// Stop waiting when the signal aborts. The awaited work carries on.
async function until<A>(work: Promise<A>, signal?: AbortSignal): Promise<A> {
  if (!signal) return work;
  signal.throwIfAborted();
  const { promise, reject } = Promise.withResolvers<never>();
  const abort = () => reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([work, promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function limit(
  options: object,
  name: string,
  fallback: number,
  max = Number.MAX_SAFE_INTEGER,
) {
  const value = (options as Record<string, unknown>)[name] ?? fallback;
  if (!Number.isInteger(value) || Number(value) < 1 || Number(value) > max)
    throw new InvalidParameter(
      "Expected a whole number from 1 to " + max + " for " + name,
    );
  return Number(value);
}

// The callback can throw anything, including a value that cannot be printed.
function describe(error: unknown) {
  try {
    return inspect(error);
  } catch {
    return "The thrown value could not be printed";
  }
}

async function decode(bytes: Buffer) {
  async function* source() {
    yield bytes;
  }
  return (await Array.fromAsync(decodeRows(source()))) as Row[];
}

export function writer(
  target: Target,
  options: WriterOptions<Row>,
): Writer<Row> {
  if (typeof options?.onBatchFailed !== "function")
    throw new InvalidParameter("Expected an onBatchFailed function");
  // ClickHouse splits an insert above about a million rows into several blocks,
  // and can then store only some of them.
  const maxRows = limit(options, "maxRows", 10_000, 1_000_000);
  const maxBytes = limit(options, "maxBytes", 8 * 1024 * 1024);
  const maxWaitMs = limit(options, "maxWaitMs", 1_000, 2 ** 31 - 1);
  const maxBuffered = limit(options, "maxBufferedBytes", 64 * 1024 * 1024);
  const maxFlushes = limit(options, "maxConcurrentFlushes", 2);

  let open: Batch | undefined;
  let timer: NodeJS.Timeout | undefined;
  let buffered = 0;
  let sending = 0;
  let closing: Promise<void> | undefined;
  const ready: Batch[] = [];
  // Calls that found the buffer full, oldest first. `open` is empty while any
  // call waits, so space always comes from a batch that is on its way.
  const waiting: Waiting[] = [];
  // Calls that have started but whose rows are not in a batch yet.
  const entering = new Set<Entry>();
  const changed = new Set<() => void>();
  // Batches that have not finished, including their onBatchFailed call.
  const live = new Set<Batch>();
  // Aborted when close() gives up.
  const lifetime = new AbortController();

  function seal() {
    clearTimeout(timer);
    if (!open) return;
    ready.push(open);
    open = undefined;
    pump();
  }

  function pump() {
    while (sending < maxFlushes && ready.length) void dispatch(ready.shift()!);
  }

  async function dispatch(batch: Batch) {
    sending++;
    const body = Buffer.concat([batch.encoder.header, ...batch.parts]);
    batch.parts.length = 0;
    const token = randomUUID();
    let failure: BatchFailed<Row> | undefined;
    let outcome: BatchFailed["outcome"] = "not-sent";
    // The client can be a wrapper that calls this writer. Start requests on an
    // empty stack, so that it never sees a half-finished change of state.
    await Promise.resolve();
    try {
      batch.controller.signal.throwIfAborted();
      outcome = "uncertain";
      await target.send(batch.encoder, body, token, batch.controller.signal);
    } catch (cause) {
      failure = await failed(
        outcome,
        body,
        outcome === "not-sent" ? undefined : token,
        cause,
      );
    }
    sending--;
    finish(batch, failure);
  }

  // Report the rows that were encoded, not the caller's objects, which may
  // have changed since.
  async function failed(
    outcome: BatchFailed["outcome"],
    body: Buffer,
    token: string | undefined,
    cause: unknown,
  ) {
    try {
      return new BatchFailed(outcome, await decode(body), token, cause);
    } catch (error) {
      return new BatchFailed<Row>(
        outcome,
        [],
        token,
        new AggregateError([cause, error], "Could not read back the batch"),
      );
    }
  }

  function finish(batch: Batch, failure?: BatchFailed<Row>) {
    batch.done = true;
    batch.failure = failure;
    batch.settled.resolve(failure);
    const release = () => {
      buffered -= batch.bytes;
      live.delete(batch);
      batch.released = true;
      admit();
      notify();
    };
    // A failed batch keeps its space until the callback is done with its rows.
    // Otherwise failures could pile up without limit during an outage.
    if (failure) void report(failure).finally(release);
    else release();
    pump();
    notify();
  }

  async function report(failure: BatchFailed<Row>) {
    // Like a request, this can call the writer.
    await Promise.resolve();
    try {
      await options.onBatchFailed(failure);
    } catch (error) {
      // Callers still receive the failure. Throwing here would end the process.
      process.emitWarning(
        "onBatchFailed threw while handling a batch of " +
          failure.rows.length +
          " rows",
        {
          type: "ClickboxWarning",
          detail: describe(error),
        },
      );
    }
  }

  function place({ encoder, body, rows }: Call) {
    if (
      open &&
      (open.encoder !== encoder ||
        open.rows + rows > maxRows ||
        open.bytes + body.length > maxBytes)
    )
      seal();
    if (!open) {
      open = {
        encoder,
        parts: [],
        controller: new AbortController(),
        rows: 0,
        bytes: 0,
        settled: Promise.withResolvers(),
        done: false,
        released: false,
      };
      live.add(open);
      timer = setTimeout(seal, maxWaitMs);
    }
    const batch = open;
    batch.parts.push(body);
    batch.rows += rows;
    batch.bytes += body.length;
    buffered += body.length;
    if (batch.rows >= maxRows || batch.bytes >= maxBytes) seal();
    return batch;
  }

  const fits = (call: Call) => buffered + call.body.length <= maxBuffered;
  function admit() {
    while (waiting.length) {
      const call = waiting[0]!;
      // Its caller is about to see the abort, so its rows must not be sent.
      const aborted = call.signal?.aborted;
      if (!aborted && !fits(call)) break;
      waiting.shift();
      if (!aborted) call.resolve(place(call));
    }
    if (waiting.length) seal();
  }

  async function accept(rows: readonly Row[], signal?: AbortSignal) {
    const encoder =
      target.ready() ??
      (await target.prepare(
        signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal,
      ));
    const chunks = await encoder.encode(rows, signal);
    signal?.throwIfAborted();
    lifetime.signal.throwIfAborted();
    // The encoder's chunks sit in 64 KiB buffers. Copy them, or every
    // single-row call would hold on to one.
    const call = { encoder, body: Buffer.concat(chunks), rows: rows.length };
    if (call.body.length > maxBuffered)
      throw new InvalidParameter(
        "These rows take " +
          call.body.length +
          " bytes, more than maxBufferedBytes. Send them with insert()",
      );
    if (!waiting.length && fits(call)) return place(call);
    const entry = { ...call, signal, ...Promise.withResolvers<Batch>() };
    waiting.push(entry);
    seal();
    try {
      return await until(entry.promise, signal);
    } catch (error) {
      const index = waiting.indexOf(entry);
      if (index >= 0) {
        waiting.splice(index, 1);
        // The next call may be small enough to fit.
        admit();
      }
      throw error;
    }
  }

  async function enter(input: Row | readonly Row[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (closing) throw new WriterClosed("The writer is closed");
    const rows = Array.isArray(input)
      ? (input as readonly Row[])
      : [input as Row];
    if (!rows.length) return;
    // Registered before encoding, which can run getters that call the writer.
    const entry: Entry = { done: false, boundary: false };
    entering.add(entry);
    try {
      return (entry.batch = await accept(rows, signal));
    } finally {
      entry.done = true;
      leave(entry);
      notify();
    }
  }

  // Sends once every call up to a flush's boundary has found its batch. If the
  // boundary call leaves first, the call before it becomes the boundary.
  function leave(entry: Entry) {
    let previous: Entry | undefined;
    if (entry.boundary)
      for (const other of entering) {
        if (other === entry) break;
        previous = other;
      }
    entering.delete(entry);
    if (!entry.boundary) return;
    if (previous) previous.boundary = true;
    else seal();
  }

  // Waits for writer state to change. An abort removes the listener, so a
  // caller that gives up leaves nothing behind on a batch that is stuck.
  function when(ready: () => boolean, signal?: AbortSignal) {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const stop = () => {
      changed.delete(check);
      signal?.removeEventListener("abort", abort);
    };
    const check = () => {
      if (!ready()) return;
      stop();
      resolve();
    };
    const abort = () => {
      stop();
      reject(signal!.reason);
    };
    if (signal?.aborted) abort();
    else {
      signal?.addEventListener("abort", abort, { once: true });
      changed.add(check);
      check();
    }
    return promise;
  }
  function notify() {
    for (const check of changed) check();
  }

  // The batches and unfinished calls that a flush has to wait for.
  const outstanding = () => ({
    batches: new Set(live),
    calls: [...entering],
  });
  type Work = ReturnType<typeof outstanding>;

  function send({ calls }: Work) {
    const last = calls.at(-1);
    if (last) last.boundary = true;
    seal();
  }

  async function finished({ batches, calls }: Work, signal?: AbortSignal) {
    await when(() => calls.every((call) => call.done), signal);
    for (const { batch } of calls) if (batch) batches.add(batch);
    const all = [...batches];
    await when(() => all.every((batch) => batch.done), signal);
    // Once close() gives up, a slow callback must not hold it any longer.
    await when(
      () => lifetime.signal.aborted || all.every((batch) => batch.released),
      signal,
    );
    const failures = all.flatMap((batch) => batch.failure ?? []);
    if (failures.length) throw new FlushFailed(failures);
  }

  function giveUp(reason: unknown) {
    lifetime.abort(reason);
    for (const call of waiting.splice(0)) call.reject(reason);
    clearTimeout(timer);
    const unsent = open ? [...ready, open] : [...ready];
    ready.length = 0;
    open = undefined;
    for (const batch of live) batch.controller.abort(reason);
    for (const batch of unsent)
      void failed(
        "not-sent",
        Buffer.concat([batch.encoder.header, ...batch.parts]),
        undefined,
        reason,
      ).then((failure) => finish(batch, failure));
    // close() may be waiting for a callback alone, with no batch left to finish.
    notify();
  }

  async function flush(signal?: AbortSignal) {
    const work = outstanding();
    send(work);
    await finished(work, signal);
  }

  async function close(signal?: AbortSignal) {
    const abort = () => giveUp(signal!.reason);
    signal?.addEventListener("abort", abort, { once: true });
    if (closing) {
      if (signal?.aborted) abort();
    } else {
      // Refuse new rows before running anything that could call the writer.
      const closed = Promise.withResolvers<void>();
      closing = closed.promise;
      // Every caller may have stopped listening. Keep the rejection handled.
      closing.catch(() => {});
      const work = outstanding();
      if (signal?.aborted) abort();
      else send(work);
      finished(work).then(closed.resolve, closed.reject);
    }
    try {
      await closing;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  return {
    async add(rows, signal) {
      await enter(rows, signal);
    },
    async write(rows, signal) {
      const batch = await enter(rows, signal);
      const failure = batch && (await until(batch.settled.promise, signal));
      if (failure) throw failure;
    },
    flush,
    close,
    async [Symbol.asyncDispose]() {
      // An earlier close() has already reported its failures.
      if (closing) await closing.catch(() => {});
      else await close();
    },
  };
}
