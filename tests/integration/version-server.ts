import { once } from "node:events";
import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import { Effect } from "effect";

export const versionServer = Effect.fn(function* (version: string) {
  let probes = 0;
  const server = createServer(async (request, response) => {
    const sql = await text(request);
    if (sql.startsWith("SELECT version()")) {
      probes++;
      if (!version) response.writeHead(403);
      response.end(JSON.stringify({ version }) + "\n");
    } else if (sql.startsWith("EXISTS TABLE")) response.end('{"result":0}\n');
    // The user has no filter that hides rows of the history.
    else if (sql.endsWith(" AS filter")) response.end('{"filter":""}\n');
    else response.end();
  });
  yield* Effect.addFinalizer(() =>
    Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    ),
  );
  server.listen(0, "127.0.0.1");
  yield* Effect.tryPromise(() => once(server, "listening"));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Missing port");
  return { url: "http://127.0.0.1:" + address.port, probes: () => probes };
});
