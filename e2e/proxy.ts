import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import { connect as tcp, type Socket } from "node:net";
import { connect as tls } from "node:tls";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import { Effect } from "effect";

// A request as the proxy saw it. The official client sends a query, command
// or DDL as the body. An insert, such as a journal append, sends
// `INSERT INTO t FORMAT JSONEachRow` in the `query` URL parameter and the rows
// as the body, so `sql` joins the two.
export type ProxyRequest = {
  readonly method: string;
  // Path and query string as the client sent them.
  readonly path: string;
  readonly params: URLSearchParams;
  readonly queryId: string | undefined;
  readonly sql: string;
};

export type Match = RegExp | ((request: ProxyRequest) => boolean);

export type Fault =
  // Forward, wait for ClickHouse to answer 200, then destroy the client
  // connection without relaying the answer.
  | "loseResponse"
  // Forward, wait for ClickHouse to answer 200, then keep the client waiting
  // without relaying the answer until the proxy closes. `held` reports it.
  | "holdResponse"
  // Never forward. Destroy the client connection.
  | "close"
  // Never forward. Answer with this status and body.
  | { readonly status: number; readonly body?: string }
  // Call `holdRequest` when the request arrives and forward it once the
  // returned promise resolves. The request then runs to completion even if the
  // client has gone. A promise that never resolves keeps it from ClickHouse.
  | { readonly holdRequest: (request: ProxyRequest) => PromiseLike<unknown> }
  // Forward with another body, for a server that reads the statement in its own
  // way. Only for requests without compression.
  | { readonly rewrite: (body: string) => string };

export type Rule = {
  readonly match: Match;
  readonly fault: Fault;
  // Fire on the first matching request only. Rules fire every time by default.
  readonly once?: boolean;
};

export type ProxyOptions = {
  // The first rule that matches a request decides its fault.
  readonly rules?: ReadonlyArray<Rule>;
  // Destroy a client connection after this long without bytes either way.
  readonly idleMs?: number;
  // Answer 414 when the path and query string exceed this many bytes.
  readonly maxUrlBytes?: number;
};

export type Seen = ProxyRequest & {
  readonly fault: Fault | undefined;
  forwarded: boolean;
  outcome:
    | "pending"
    // ClickHouse's answer reached the client.
    | "relayed"
    | "lost"
    | "held"
    | "closed"
    | "answered"
    | "uriTooLong"
    | "cut"
    | "upstreamError";
};

const matches = (match: Match, request: ProxyRequest) =>
  typeof match === "function" ? match(request) : request.sql.search(match) >= 0;

const decode = (body: Buffer, encoding: string | undefined) => {
  try {
    if (encoding === "gzip") return gunzipSync(body).toString();
    if (encoding === "zstd") return zstdDecompressSync(body).toString();
  } catch {
    // Match against the raw bytes below.
  }
  return body.toString();
};

// Hop-by-hop headers and the body framing, which the proxy rewrites.
const replaced = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "content-length",
  "te",
  "upgrade",
]);

const head = (incoming: IncomingMessage, host: string, length: number) => {
  const lines = [`${incoming.method} ${incoming.url} HTTP/1.1`];
  const raw = incoming.rawHeaders;
  for (let i = 0; i < raw.length; i += 2)
    if (!replaced.has(raw[i]!.toLowerCase()))
      lines.push(raw[i] + ": " + raw[i + 1]);
  lines.push("Host: " + host, "Connection: close");
  lines.push("Content-Length: " + length, "", "");
  return lines.join("\r\n");
};

// A local HTTP proxy to `target` that injects faults chosen by request
// content. Responses are relayed byte by byte as they arrive, so ClickHouse
// progress headers reach the client and count as activity. Each request uses
// its own upstream connection and the proxy closes the client connection after
// the response.
export const proxy = Effect.fn("Fixture.proxy")(function* (
  target: string,
  options: ProxyOptions = {},
) {
  const upstreamUrl = new URL(target);
  const rules = (options.rules ?? []).map((rule) => ({ ...rule, armed: true }));
  const requests: Seen[] = [];
  const active = new Map<Socket, Seen>();
  const upstreams = new Set<Socket>();
  const listeners = new Set<() => void>();

  const forward = (
    incoming: IncomingMessage,
    client: Socket,
    body: Buffer,
    seen: Seen,
    // Run to completion even if the client leaves.
    detached = false,
  ) => {
    const secure = upstreamUrl.protocol === "https:";
    const port = Number(upstreamUrl.port || (secure ? 443 : 80));
    const upstream = secure
      ? tls({
          host: upstreamUrl.hostname,
          port,
          servername: upstreamUrl.hostname,
        })
      : tcp(port, upstreamUrl.hostname);
    upstreams.add(upstream);
    seen.forwarded = true;
    const held: Buffer[] = [];
    // Record the outcome before the client can observe it.
    const relay = (chunk: Buffer) => {
      if (client.destroyed) return;
      if (seen.outcome === "pending") seen.outcome = "relayed";
      client.write(chunk);
    };
    const keep = seen.fault === "loseResponse" || seen.fault === "holdResponse";
    upstream.on("data", (chunk: Buffer) => {
      if (keep) held.push(chunk);
      else relay(chunk);
    });
    upstream.on("end", () => {
      if (keep) {
        const response = Buffer.concat(held);
        if (response.toString("latin1", 0, 13) === "HTTP/1.1 200 ") {
          if (seen.fault === "holdResponse" && seen.outcome === "pending") {
            seen.outcome = "held";
            for (const listener of listeners) listener();
            return;
          }
          if (seen.outcome === "pending") seen.outcome = "lost";
          client.destroy();
          return;
        }
        // An error response proves nothing committed, so relay it.
        relay(response);
      }
      if (client.destroyed && seen.outcome === "pending") seen.outcome = "lost";
      // The response is complete, so a later idle timeout is not a cut.
      active.delete(client);
      client.end();
    });
    upstream.on("error", () => {
      if (seen.outcome === "pending") seen.outcome = "upstreamError";
      client.destroy();
    });
    upstream.on("close", () => upstreams.delete(upstream));
    if (!detached) client.on("close", () => upstream.destroy());
    upstream.write(head(incoming, upstreamUrl.host, body.length));
    upstream.end(body);
  };

  const server = createServer(
    { maxHeaderSize: 1024 * 1024 },
    (incoming, outgoing) => {
      const chunks: Buffer[] = [];
      incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
      incoming.on("end", () => {
        const body = Buffer.concat(chunks);
        const path = incoming.url ?? "/";
        const params = new URL(path, "http://proxy").searchParams;
        const encoding = incoming.headers["content-encoding"];
        const request: ProxyRequest = {
          method: incoming.method ?? "GET",
          path,
          params,
          queryId: params.get("query_id") ?? undefined,
          sql: [params.get("query"), decode(body, encoding)]
            .filter(Boolean)
            .join("\n"),
        };
        const tooLong =
          options.maxUrlBytes !== undefined &&
          Buffer.byteLength(path) > options.maxUrlBytes;
        const rule = tooLong
          ? undefined
          : rules.find((rule) => rule.armed && matches(rule.match, request));
        if (rule?.once) rule.armed = false;
        const seen: Seen = {
          ...request,
          fault: rule?.fault,
          forwarded: false,
          outcome: "pending",
        };
        requests.push(seen);
        const client = incoming.socket;
        active.set(client, seen);
        client.on("close", () => active.delete(client));
        const answer = (status: number, text: string) =>
          outgoing
            .writeHead(status, {
              "content-type": "text/plain; charset=UTF-8",
              connection: "close",
            })
            .end(text);
        if (tooLong) {
          seen.outcome = "uriTooLong";
          answer(414, "URI Too Long");
        } else if (rule?.fault === "close") {
          seen.outcome = "closed";
          client.destroy();
        } else if (
          typeof rule?.fault === "object" &&
          "holdRequest" in rule.fault
        ) {
          const { holdRequest } = rule.fault;
          void Promise.resolve(holdRequest(request)).then(() =>
            forward(incoming, client, body, seen, true),
          );
        } else if (typeof rule?.fault === "object" && "rewrite" in rule.fault)
          forward(
            incoming,
            client,
            Buffer.from(rule.fault.rewrite(body.toString())),
            seen,
          );
        else if (typeof rule?.fault === "object") {
          seen.outcome = "answered";
          answer(rule.fault.status, rule.fault.body ?? "");
        } else forward(incoming, client, body, seen);
      });
    },
  );
  if (options.idleMs !== undefined)
    // Socket timeouts count reads and writes, including relayed header bytes.
    server.setTimeout(options.idleMs, (socket: Socket) => {
      const seen = active.get(socket);
      if (seen) seen.outcome = "cut";
      socket.destroy();
    });
  yield* Effect.acquireRelease(
    Effect.promise(async () => {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
    }),
    () =>
      Effect.sync(() => {
        server.closeAllConnections();
        server.close();
        for (const upstream of upstreams) upstream.destroy();
      }),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw Error("No proxy port");
  const local = new URL(target);
  local.protocol = "http:";
  local.host = "127.0.0.1:" + address.port;
  return {
    // Use in place of `target`. Credentials, path and parameters are kept.
    url: local.href,
    requests: requests as ReadonlyArray<Seen>,
    // Requests that reached ClickHouse and match.
    sent: (match: Match) =>
      requests.filter((seen) => seen.forwarded && matches(match, seen)),
    // Waits until ClickHouse has answered a matching request held by a
    // "holdResponse" rule. Its client is still waiting.
    held: (match: Match) =>
      Effect.promise(
        () =>
          new Promise<Seen>((resolve) => {
            const check = () => {
              const seen = requests.find(
                (r) => r.outcome === "held" && matches(match, r),
              );
              if (!seen) return;
              listeners.delete(check);
              resolve(seen);
            };
            listeners.add(check);
            check();
          }),
      ),
  };
});

// Poll a condition the proxy updates outside Effect, such as a request outcome.
export const until = (condition: () => boolean) =>
  Effect.promise(async () => {
    while (!condition()) await new Promise((resolve) => setTimeout(resolve, 5));
  });

// Runs the changes of each pair when its request arrives, before ClickHouse gets
// that request.
export const held = Effect.fn("Proxy.held")(function* <E, R, B, F, Q>(
  url: string,
  pairs: ReadonlyArray<readonly [Match, Effect.Effect<unknown, E, R>]>,
  apply: (url: string) => Effect.Effect<B, F, Q>,
) {
  const holds = pairs.map(([match, changes]) => ({
    match,
    changes,
    arrived: Promise.withResolvers<void>(),
    gate: Promise.withResolvers<void>(),
  }));
  const slow = yield* proxy(url, {
    rules: holds.map(({ match, arrived, gate }) => ({
      match,
      once: true,
      fault: {
        holdRequest: () => {
          arrived.resolve();
          return gate.promise;
        },
      },
    })),
  });
  yield* Effect.all(
    [
      apply(slow.url),
      ...holds.map(({ changes, arrived, gate }) =>
        Effect.promise(() => arrived.promise).pipe(
          Effect.andThen(changes),
          Effect.ensuring(Effect.sync(() => gate.resolve())),
        ),
      ),
    ],
    { concurrency: "unbounded" },
  );
  return slow;
});
