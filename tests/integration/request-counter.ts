import { createServer } from "node:http";
import { once } from "node:events";
import { Effect } from "effect";

/** A server that only counts the requests it gets. */
export const requestCounter = Effect.gen(function* () {
  let requests = 0;
  const http = createServer((_, response) => {
    requests++;
    response.end("1\n");
  });
  yield* Effect.addFinalizer(() =>
    Effect.promise(
      () =>
        new Promise<void>((resolve) => {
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
    requests: () => requests,
  };
});
