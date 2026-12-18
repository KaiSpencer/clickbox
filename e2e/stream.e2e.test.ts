// Load the test API before the client so Vitest finds the suite on Node 24.
import { expect, it } from "@effect/vitest";
import { createServer } from "node:http";
import { once } from "node:events";
import { createClient, type WarnLogParams } from "@clickhouse/client";
import { Deferred, Effect, Fiber, Stream } from "effect";
import { ClickHouse } from "@clickbox/effect";
import { query } from "clickbox";

it.live(
  "interrupting an Effect stream closes the HTTP response after the first row",
  () =>
    Effect.gen(function* () {
      const first = yield* Deferred.make<unknown>();
      const closed = Promise.withResolvers<void>();
      const server = createServer((request, response) => {
        request.resume();
        response.on("close", () => closed.resolve());
        response.write(
          Buffer.concat([Buffer.from("\x01\x02id\x06UInt64"), Buffer.alloc(8)]),
        );
        // Deliberately leave the response open until the consumer interrupts.
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          server.closeAllConnections();
          server.close();
        }),
      );
      server.listen(0, "127.0.0.1");
      yield* Effect.promise(() => once(server, "listening"));
      const address = server.address();
      if (!address || typeof address === "string")
        throw Error("Missing HTTP port");
      let interrupting = false;
      const client = createClient({
        url: "http://127.0.0.1:" + address.port,
        request_timeout: 5000,
        log: {
          LoggerClass: class {
            trace = console.trace;
            debug = console.debug;
            info = console.info;
            error = console.error;
            warn(warning: WarnLogParams) {
              // The client warns even when we deliberately abort an unfinished response.
              if (
                interrupting &&
                !warning.err &&
                warning.module === "Connection" &&
                warning.args?.event === "close" &&
                warning.message.startsWith(
                  "Exec: socket was closed or ended before the response was fully read.",
                )
              )
                return;
              console.warn(warning);
            }
          },
        },
      });
      yield* Effect.addFinalizer(() => Effect.promise(() => client.close()));
      const fiber = yield* Effect.gen(function* () {
        const db = yield* ClickHouse;
        yield* db
          .stream(query("SELECT id FROM events", {}), {})
          .pipe(Stream.runForEach((row) => Deferred.succeed(first, row)));
      }).pipe(Effect.provide(ClickHouse.layer(client)), Effect.forkChild);
      expect(
        yield* Deferred.await(first).pipe(Effect.timeout("5 seconds")),
      ).toEqual({ id: 0n });
      interrupting = true;
      yield* Fiber.interrupt(fiber);
      yield* Effect.promise(() => closed.promise).pipe(
        Effect.timeout("2 seconds"),
      );
    }),
);
