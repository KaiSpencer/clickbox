// Load the test API before the client so Vitest finds the suite on Node 24.
import { expect, it } from "@effect/vitest";
import { createServer } from "node:http";
import { once } from "node:events";
import { createClient, type WarnLogParams } from "@clickhouse/client";
import { Deferred, Effect, Fiber, Stream } from "effect";
import { ClickHouse } from "clickbox/effect";
import { query } from "clickbox";
import { connect } from "./server.ts";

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

it.live("a mid-stream server error yields only genuine rows", () =>
  Effect.gen(function* () {
    const client = yield* connect(
      process.env.CLICKBOX_E2E_URL ?? "http://default:clickbox@127.0.0.1:18123",
    );
    // Only 25.11+ tags the exception block. Older servers stay unchanged.
    const [probe] = yield* Effect.promise(() =>
      client
        .query({
          query:
            "SELECT toUInt32(splitByChar('.', version())[1]) * 100 + toUInt32(splitByChar('.', version())[2]) >= 2511 AS tagged",
          format: "JSONEachRow",
        })
        .then((r) => r.json<{ tagged: number }>()),
    );
    if (!probe?.tagged) return;
    let rows = 0;
    const error = yield* Effect.tryPromise(async () => {
      for await (const row of query(
        "SELECT throwIf(number = 3000000, 'boom') AS x FROM system.numbers LIMIT 6000000",
        {},
      ).stream(client, {})) {
        if (row.x !== 0) throw Error("Decoded a row from the exception block");
        rows++;
      }
    }).pipe(Effect.flip);
    expect(error.cause).toMatchObject({
      _tag: "DatabaseRejected",
      cause: expect.objectContaining({
        code: "395",
        message: expect.stringContaining("boom"),
      }),
    });
    expect(rows).toBeLessThanOrEqual(3000000);
  }),
);
