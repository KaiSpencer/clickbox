import { Readable } from "node:stream";
import type { ClickHouseClient } from "@clickhouse/client";
import { ClickHouse, type WriterOptions } from "clickbox/effect";
import {
  Cause,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Scope,
} from "effect";
import { expect, it } from "@effect/vitest";
import { vi } from "vitest";
import { type BatchFailed, insert } from "clickbox";
import type { Value } from "clickbox/sql";
import { decodeRows } from "../src/rows.ts";

type Row = Record<string, Value>;
const row = (id: number) => ({ id: BigInt(id) });
const statement = insert("t", ["id"]);

function fixture() {
  const sent: Record<string, unknown>[][] = [];
  const exec = vi.fn(({ values }: { values: Readable }) =>
    Array.fromAsync(decodeRows(values)).then((rows) => {
      sent.push(rows);
      return { stream: Readable.from([]) };
    }),
  );
  const columns = [{ name: "id", type: "UInt64", default_type: "" }];
  const client = {
    query: () =>
      Promise.resolve({ close() {}, json: () => Promise.resolve(columns) }),
    exec,
  } as unknown as ClickHouseClient;
  const failures: BatchFailed<Row>[] = [];
  const open = <RX = never>(options: Partial<WriterOptions<Row, RX>> = {}) =>
    ClickHouse.use((db) =>
      db.writer(statement, {
        maxWaitMs: 60_000,
        onBatchFailed: (failure) =>
          Effect.sync(() => void failures.push(failure)),
        ...options,
      }),
    );
  const run = <A, E>(effect: Effect.Effect<A, E, ClickHouse | Scope.Scope>) =>
    effect.pipe(Effect.scoped, Effect.provide(ClickHouse.layer(client)));
  return { sent, exec, failures, open, run };
}
const never = () => new Promise<never>(() => {});
// Let calls that have started reach the point where they wait.
const settle = Effect.sleep("10 millis");

it.live("sends the remaining rows when the scope closes", () =>
  Effect.gen(function* () {
    const { sent, open, run } = fixture();
    yield* run(
      Effect.gen(function* () {
        const writer = yield* open();
        yield* writer.add(row(1));
        yield* writer.add([row(2), row(3)]);
        expect(sent).toEqual([]);
      }),
    );
    expect(sent).toEqual([[row(1), row(2), row(3)]]);
  }),
);

it.live("sends accepted rows even if the program fails or is interrupted", () =>
  Effect.gen(function* () {
    for (const end of [Effect.fail("stop"), Effect.interrupt]) {
      const { sent, open, run } = fixture();
      yield* run(
        Effect.gen(function* () {
          const writer = yield* open();
          yield* writer.add(row(1));
          yield* end;
        }),
      ).pipe(Effect.exit);
      expect(sent).toEqual([[row(1)]]);
    }
  }),
);

it.live("fails write, flush and close with typed errors", () =>
  Effect.gen(function* () {
    const { exec, failures, open, run } = fixture();
    exec.mockRejectedValue(Error("outage"));
    yield* run(
      Effect.gen(function* () {
        const writer = yield* open();
        const write = yield* Effect.forkChild(
          Effect.flip(writer.write(row(1))),
        );
        yield* settle;
        const flush = yield* Effect.flip(writer.flush);
        expect(flush._tag).toBe("FlushFailed");
        expect(yield* Fiber.join(write)).toBe(flush.failures[0]);
        expect(failures).toEqual(flush.failures);
        expect(failures[0]).toMatchObject({
          _tag: "BatchFailed",
          outcome: "uncertain",
          rows: [row(1)],
        });

        const invalid = yield* Effect.flip(writer.add({ id: -1n }));
        expect(invalid._tag).toBe("InvalidParameter");
        yield* writer.add(row(2));
        expect((yield* Effect.flip(writer.close))._tag).toBe("FlushFailed");
        expect((yield* Effect.flip(writer.add(row(3))))._tag).toBe(
          "WriterClosed",
        );
      }),
    );
    expect(failures).toHaveLength(2);
  }),
);

it.live("a resource that onBatchFailed acquires stays open while it runs", () =>
  Effect.gen(function* () {
    // The batch fails while the scope closes, or just before.
    for (const early of [false, true]) {
      const { exec, open, run } = fixture();
      exec.mockRejectedValue(Error("outage"));
      const events: string[] = [];
      const started = yield* Deferred.make<void>();
      const file = Effect.acquireRelease(
        Effect.sync(() => void events.push("open")),
        () => Effect.sync(() => void events.push("close")),
      );
      yield* run(
        Effect.gen(function* () {
          const writer = yield* open({
            onBatchFailed: () =>
              Effect.gen(function* () {
                yield* file;
                yield* Deferred.succeed(started, undefined);
                yield* Effect.sleep("20 millis");
                events.push("write");
              }),
          });
          yield* writer.add(row(1));
          if (early) {
            yield* Effect.forkChild(Effect.exit(writer.flush));
            yield* Deferred.await(started);
            expect(events).toEqual(["open"]);
          }
        }),
      );
      expect(events).toEqual(["open", "write", "close"]);
    }
  }),
);

it.live("rejects invalid options with a typed error", () =>
  Effect.gen(function* () {
    const { open, run } = fixture();
    // JavaScript callers can leave out the handler.
    for (const options of [{ maxRows: 0 }, { onBatchFailed: undefined! }]) {
      const error = yield* run(Effect.flip(open(options)));
      expect(error._tag).toBe("InvalidParameter");
    }
  }),
);

it.live(
  "onBatchFailed uses services and finishes before they are released",
  () =>
    Effect.gen(function* () {
      class Store extends Context.Service<
        Store,
        { save: (rows: readonly Row[]) => Effect.Effect<void> }
      >()("Store") {}
      const { exec, open, run } = fixture();
      exec.mockRejectedValue(Error("outage"));
      const events: unknown[] = [];
      const store = Layer.effect(
        Store,
        Effect.acquireRelease(
          Effect.succeed({
            save: (rows: readonly Row[]) =>
              Effect.sleep("20 millis").pipe(
                Effect.andThen(Effect.sync(() => void events.push(rows))),
              ),
          }),
          () => Effect.sync(() => void events.push("released")),
        ),
      );
      const program = (close: boolean) =>
        Effect.scoped(
          Effect.gen(function* () {
            const writer = yield* open({
              onBatchFailed: ({ rows }) => Store.use((db) => db.save(rows)),
            });
            yield* writer.add(row(1));
            // An interrupted close does not wait for the callback. The scope does.
            if (close)
              yield* writer.close.pipe(
                Effect.timeout("5 millis"),
                Effect.ignore,
              );
          }),
        ).pipe(Effect.provide(store));
      for (const close of [false, true]) {
        events.length = 0;
        yield* run(program(close));
        expect(events).toEqual([[row(1)], "released"]);
      }
    }),
);

it.live("a defect in onBatchFailed does not lose the failure", () =>
  Effect.gen(function* () {
    const { sent, exec, open, run } = fixture();
    exec.mockRejectedValueOnce(Error("outage"));
    const warning = vi.spyOn(process, "emitWarning").mockReturnValue();
    try {
      yield* run(
        Effect.gen(function* () {
          const writer = yield* open({
            onBatchFailed: () => Effect.die(Error("bug")),
          });
          yield* writer.add(row(1));
          expect((yield* Effect.flip(writer.flush)).failures).toHaveLength(1);
          const write = yield* Effect.forkChild(writer.write(row(2)));
          yield* settle;
          yield* writer.flush;
          yield* Fiber.join(write);
          expect(sent).toEqual([[row(2)]]);
        }),
      );
      expect(warning).toHaveBeenCalledTimes(1);
    } finally {
      warning.mockRestore();
    }
  }),
);

it.live("interrupting write or flush leaves the batch to be sent", () =>
  Effect.gen(function* () {
    const { sent, exec, open, run } = fixture();
    const answer = Promise.withResolvers<void>();
    const send = exec.getMockImplementation()!;
    exec.mockImplementationOnce((call) =>
      answer.promise.then(() => send(call)),
    );
    yield* run(
      Effect.gen(function* () {
        const writer = yield* open();
        const write = yield* Effect.forkChild(writer.write(row(1)));
        yield* settle;
        yield* Fiber.interrupt(write);
        const flush = yield* Effect.forkChild(writer.flush);
        yield* Effect.promise(() =>
          vi.waitFor(() => expect(exec).toHaveBeenCalledTimes(1)),
        );
        yield* Fiber.interrupt(flush);
        expect(sent).toEqual([]);
        // Answer even if a check fails, or the scope would wait forever.
      }).pipe(Effect.ensuring(Effect.sync(() => answer.resolve()))),
    );
    expect(sent).toEqual([[row(1)]]);
  }),
);

it.live(
  "a timeout on close gives up on unsent rows and stops the scope waiting",
  () =>
    Effect.gen(function* () {
      const { exec, failures, open, run } = fixture();
      exec.mockImplementation(never);
      const exits = yield* run(
        Effect.gen(function* () {
          const writer = yield* open({
            maxRows: 1,
            maxConcurrentFlushes: 1,
            maxBufferedBytes: 16,
          });
          yield* writer.add(row(1));
          yield* writer.add(row(2));
          // No space is left for this one.
          const add = yield* Effect.forkChild(Effect.exit(writer.add(row(3))));
          yield* settle;
          const close = yield* writer.close.pipe(
            Effect.timeout("5 millis"),
            Effect.exit,
          );
          return { add: yield* Fiber.join(add), close };
        }),
      );
      expect(Exit.isFailure(exits.close)).toBe(true);
      // A typed failure, not a defect.
      expect(
        Exit.isFailure(exits.add) && Cause.squash(exits.add.cause),
      ).toMatchObject({ _tag: "WriterClosed" });
      expect(Exit.isFailure(exits.add) && Cause.hasDies(exits.add.cause)).toBe(
        false,
      );
      expect(failures.map((f) => [f.outcome, f.rows]).sort()).toEqual([
        ["not-sent", [row(2)]],
        ["uncertain", [row(1)]],
      ]);
    }),
);

it.live("a finalizer can limit how long the scope waits for the writer", () =>
  Effect.gen(function* () {
    // The program ends by itself, or is interrupted, as on SIGTERM.
    for (const interrupted of [false, true]) {
      const { exec, failures, open, run } = fixture();
      exec.mockImplementation(never);
      const program = yield* run(
        Effect.gen(function* () {
          const writer = yield* open({ maxRows: 1 });
          yield* Effect.addFinalizer(() =>
            writer.close.pipe(Effect.timeout("20 millis"), Effect.ignore),
          );
          yield* writer.add(row(1));
          if (interrupted) yield* Effect.never;
        }),
      ).pipe(Effect.forkChild);
      yield* settle;
      const end = interrupted ? Fiber.interrupt(program) : Fiber.join(program);
      yield* end.pipe(Effect.timeout("2 seconds"));
      expect(failures.map((f) => f.outcome)).toEqual(["uncertain"]);
    }
  }),
);
