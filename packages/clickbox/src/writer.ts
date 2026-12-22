import { AsyncLocalStorage } from "node:async_hooks";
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

// Functions that take rows are properties, not methods, because TypeScript
// does not check the parameters of methods strictly.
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
  readonly onBatchFailed: (failure: BatchFailed<R>) => void | PromiseLike<void>;
}

export interface Writer<R> extends AsyncDisposable {
  /**
   * Resolves once the rows are checked and buffered. They are not in
   * ClickHouse yet.
   */
  readonly add: (rows: R | readonly R[], signal?: AbortSignal) => Promise<void>;
  /** Resolves once ClickHouse has confirmed the batch that holds the rows. */
  readonly write: (
    rows: R | readonly R[],
    signal?: AbortSignal,
  ) => Promise<void>;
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
  // The write() calls that wait for this batch.
  readonly waiters: Set<(failure?: BatchFailed<Row>) => void>;
  done: boolean;
  failure?: BatchFailed<Row>;
  // The earliest call with rows in this batch.
  first: number;
};

// A call whose rows are not in a batch yet, in a list ordered by start.
type Entry = {
  readonly order: number;
  // Send the open batch once this call and all earlier ones have a batch.
  sends: boolean;
  previous?: Entry;
  next?: Entry;
};

// A flush() or close() that is waiting for every call up to `last`.
type Flush = PromiseWithResolvers<void> & {
  readonly last: number;
  readonly failures: BatchFailed<Row>[];
};

type Call = {
  encoder: RowEncoder;
  body: Buffer;
  rows: number;
  order: number;
};
type Waiting = Call & PromiseWithResolvers<Batch> & { signal?: AbortSignal };

// Stop waiting when the signal aborts. The awaited work carries on.
async function until<A>(work: Promise<A>, signal?: AbortSignal): Promise<A> {
  if (!signal) return work;
  const { promise, reject } = Promise.withResolvers<never>();
  const abort = () => reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  try {
    return await Promise.race([work, promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

// The failure of a batch, if any, once it is done. An abort removes the waiter,
// so a caller that gives up leaves nothing behind on the batch.
async function settled(batch: Batch, signal?: AbortSignal) {
  if (batch.done) return batch.failure;
  const { promise, resolve } = Promise.withResolvers<
    BatchFailed<Row> | undefined
  >();
  batch.waiters.add(resolve);
  try {
    return await until(promise, signal);
  } finally {
    batch.waiters.delete(resolve);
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

  // A batch holds rows from many callers. Send and report it in the async context
  // that created the writer, so that it never belongs to one of them.
  const own = AsyncLocalStorage.snapshot();
  let open: Batch | undefined;
  let timer: NodeJS.Timeout | undefined;
  let buffered = 0;
  let sending = 0;
  let closing: Promise<void> | undefined;
  const ready: Batch[] = [];
  // Calls that found the buffer full, oldest first. `open` is empty while any
  // call waits, so space always comes from a batch that is on its way.
  const waiting: Waiting[] = [];
  let calls = 0;
  let oldest: Entry | undefined;
  let newest: Entry | undefined;
  const flushes = new Set<Flush>();
  let closer: Flush | undefined;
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
    while (sending < maxFlushes && ready.length)
      void own(dispatch, ready.shift()!);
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
      const { signal } = batch.controller;
      // The race keeps close() on time even if the client ignores its signal.
      await until(target.send(batch.encoder, body, token, signal), signal);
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
    if (failure)
      for (const flush of flushes)
        if (batch.first <= flush.last) flush.failures.push(failure);
    for (const resolve of batch.waiters) resolve(failure);
    batch.waiters.clear();
    const release = () => {
      buffered -= batch.bytes;
      live.delete(batch);
      admit();
      notify();
    };
    // A failed batch keeps its space until the callback is done with its rows.
    // Otherwise failures could pile up without limit during an outage.
    if (failure) void own(() => report(failure).finally(release));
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

  function place({ encoder, body, rows, order }: Call) {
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
        waiters: new Set(),
        done: false,
        first: order,
      };
      live.add(open);
      timer = own(() => setTimeout(seal, maxWaitMs));
    }
    const batch = open;
    batch.parts.push(body);
    batch.rows += rows;
    batch.first = Math.min(batch.first, order);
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
      if (aborted) call.reject(call.signal!.reason);
      else call.resolve(place(call));
    }
    if (waiting.length) seal();
  }

  // Join the encoder's chunks. This is a separate function because a call that
  // waits for space keeps its local variables, which would include the chunks.
  async function compact(
    encoder: RowEncoder,
    rows: readonly Row[],
    stop: Pick<AbortSignal, "throwIfAborted">,
  ) {
    return Buffer.concat(await encoder.encode(rows, stop, maxBuffered));
  }

  async function accept(
    rows: readonly Row[],
    order: number,
    signal?: AbortSignal,
  ) {
    const encoder =
      target.ready() ??
      (await target.prepare(
        signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal,
      ));
    const count = rows.length;
    const stop = {
      throwIfAborted() {
        signal?.throwIfAborted();
        lifetime.signal.throwIfAborted();
      },
    };
    // Either signal can abort while the result of an await is on its way here.
    stop.throwIfAborted();
    const body = await compact(encoder, rows, stop);
    stop.throwIfAborted();
    const call = { encoder, body, rows: count, order };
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
    if (closer) throw new WriterClosed("The writer is closed");
    // Registered before reading the rows, whose getters can call the writer.
    const entry: Entry = { order: ++calls, sends: false, previous: newest };
    if (newest) newest.next = entry;
    else oldest = entry;
    newest = entry;
    try {
      const rows = Array.isArray(input)
        ? (input as readonly Row[])
        : [input as Row];
      if (!rows.length) return;
      return await accept(rows, entry.order, signal);
    } finally {
      leave(entry);
      notify();
    }
  }

  function leave({ sends, previous, next }: Entry) {
    if (previous) previous.next = next;
    else oldest = next;
    if (next) next.previous = previous;
    else newest = previous;
    // The calls before this one still have to find a batch before it is sent.
    if (sends && previous) previous.sends = true;
    else if (sends) seal();
  }

  // Whether a call up to this one, or a batch holding its rows, is unfinished.
  function busy(last: number, callbacks = true) {
    if (oldest && oldest.order <= last) return true;
    for (const batch of live)
      if (batch.first <= last && (callbacks || !batch.done)) return true;
    return false;
  }

  function notify() {
    // Later flushes cover everything that earlier ones do.
    for (const flush of flushes) {
      if (busy(flush.last)) break;
      flushes.delete(flush);
      flush.resolve();
    }
    // Once close() gives up, a slow callback must not hold it any longer.
    if (closer && lifetime.signal.aborted && !busy(Infinity, false)) {
      flushes.delete(closer);
      closer.resolve();
    }
  }

  function begin() {
    const flush: Flush = {
      last: calls,
      failures: Array.from(live).flatMap((batch) => batch.failure ?? []),
      ...Promise.withResolvers<void>(),
    };
    flushes.add(flush);
    return flush;
  }

  function send() {
    if (newest) newest.sends = true;
    seal();
  }

  // An abort removes the flush, so a caller that gives up leaves nothing
  // behind on a batch or callback that is stuck.
  async function finished(flush: Flush, signal?: AbortSignal) {
    const abort = () => {
      flushes.delete(flush);
      flush.reject(signal!.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    notify();
    try {
      await flush.promise;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
    if (flush.failures.length) throw new FlushFailed(flush.failures);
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
    const work = begin();
    send();
    await finished(work, signal);
  }

  async function close(signal?: AbortSignal) {
    const abort = () => giveUp(signal!.reason);
    signal?.addEventListener("abort", abort, { once: true });
    if (!closer) {
      closer = begin();
      closing = finished(closer);
      // Every caller may have stopped listening. Keep the rejection handled.
      closing.catch(() => {});
      if (signal?.aborted) abort();
      else send();
    } else if (signal?.aborted) abort();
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
      const failure = batch && (await settled(batch, signal));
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
