import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { cli, run } from "./fixtures.ts";
import { emptyProject, serverTests } from "./server.ts";

// Forward to the test server and count requests, independent of timing.
const countingProxy = (target: string) =>
  Effect.acquireRelease(
    Effect.callback<{
      url: string;
      requests: () => number;
      close: () => void;
    }>((resume) => {
      let requests = 0;
      const upstream = new URL(target);
      const server = createServer((req, res) => {
        requests++;
        const forward = request(
          {
            host: upstream.hostname,
            port: upstream.port,
            method: req.method,
            path: req.url,
            headers: req.headers,
          },
          (response) => {
            res.writeHead(response.statusCode ?? 502, response.headers);
            response.pipe(res);
          },
        );
        forward.on("error", (error) => res.destroy(error));
        req.pipe(forward);
      });
      server.listen(0, "127.0.0.1", () => {
        const url = new URL(upstream);
        url.host = "127.0.0.1:" + (server.address() as AddressInfo).port;
        resume(
          Effect.succeed({
            url: url.href,
            requests: () => requests,
            close: () => server.close(),
          }),
        );
      });
    }),
    (proxy) => Effect.sync(proxy.close),
  );

serverTests("Migration scaling", (it) => {
  it.effect(
    "sends the same number of requests for migrate plan on an applied target with 5 or 25 tables",
    () =>
      Effect.gen(function* () {
        const planRequests = Effect.fn("planRequests")(function* (
          tables: number,
        ) {
          const { addMigration, exec, url, migrations, cwd } =
            yield* emptyProject;
          yield* addMigration(
            "tables",
            Array.from(
              { length: tables },
              (_, i) =>
                `CREATE TABLE t${i} (id UInt64, name String) ENGINE=MergeTree ORDER BY id`,
            ).join(";\n"),
          );
          expect((yield* exec(["migrate", "apply"])).applied).toHaveLength(
            tables,
          );
          const proxy = yield* countingProxy(url);
          const result = yield* run(
            ["node", cli, "migrate", "plan", migrations, "--json"],
            proxy.url,
            undefined,
            cwd,
          );
          expect(JSON.parse(result!.stdout)).toMatchObject({
            applied: tables,
            pending: 0,
          });
          return proxy.requests();
        });
        const small = yield* planRequests(5);
        const larger = yield* planRequests(25);
        expect(small).toBeGreaterThan(0);
        expect(larger).toBe(small);
      }),
  );
});
