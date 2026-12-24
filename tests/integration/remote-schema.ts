import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import { once } from "node:events";
import { Effect } from "effect";
export const remoteSchema = Effect.gen(function* () {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let reads = 0,
    unexpected = 0;
  const http = createServer(async (req, res) => {
    const query = await text(req);
    // Asks whether the server refuses a setting.
    if (query.startsWith("SELECT 1") || query.includes("system.functions")) {
      res.end();
      return;
    }
    if (query.includes("system.columns")) {
      reads++;
      res.end(
        '{"table":"events","name":"id","type":"UInt64","is_in_sorting_key":1}\n',
      );
    } else if (query.includes("DESCRIBE TABLE")) {
      started.resolve();
      await release.promise;
      res.end('{"name":"id","type":"UInt64"}\n');
    } else {
      unexpected++;
      res.writeHead(400).end();
    }
  });
  yield* Effect.addFinalizer(() =>
    Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          release.resolve();
          http.close(() => resolve());
          http.closeAllConnections();
        }),
    ),
  );
  http.listen(0, "127.0.0.1");
  yield* Effect.tryPromise(() => once(http, "listening"));
  const address = http.address();
  if (!address || typeof address === "string")
    throw Error("Expected TCP address");
  return {
    url: "http://127.0.0.1:" + address.port,
    started: Effect.promise(() => started.promise),
    release,
    reads: () => reads,
    unexpected: () => unexpected,
  };
});
