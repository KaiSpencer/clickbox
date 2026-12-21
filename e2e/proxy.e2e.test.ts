import { Effect, Fiber } from "effect";
import { expect } from "@effect/vitest";
import { proxy, until } from "./proxy.ts";
import { connect, database, serverTests } from "./server.ts";

const setup = Effect.gen(function* () {
  const { client, url } = yield* database;
  yield* Effect.promise(() =>
    client.command({
      query: "CREATE TABLE t (id UInt32) ENGINE=MergeTree ORDER BY id",
    }),
  );
  const ids = Effect.promise(async () => {
    const result = await client.query({
      query: "SELECT id FROM t ORDER BY id",
      format: "JSONEachRow",
    });
    return (await result.json<{ id: number }>()).map((row) => row.id);
  });
  return { client, url, ids };
});

serverTests("Fault proxy", (it) => {
  it.effect("loses the response after ClickHouse commits the write", () =>
    Effect.gen(function* () {
      const { url, ids } = yield* setup;
      const faulty = yield* proxy(url, {
        rules: [
          { match: /INSERT INTO t VALUES/, fault: "loseResponse" },
          // Inserts send the statement in the URL and the rows as the body.
          { match: /^INSERT INTO t FORMAT[^]*"id":2/, fault: "loseResponse" },
        ],
      });
      const client = yield* connect(faulty.url);
      yield* Effect.flip(
        Effect.tryPromise(() =>
          client.command({ query: "INSERT INTO t VALUES (1)" }),
        ),
      );
      yield* Effect.flip(
        Effect.tryPromise(() =>
          client.insert({
            table: "t",
            values: [{ id: 2 }],
            format: "JSONEachRow",
          }),
        ),
      );
      expect(yield* ids).toEqual([1, 2]);
      expect(faulty.sent(/INSERT INTO t/).map((seen) => seen.outcome)).toEqual([
        "lost",
        "lost",
      ]);
    }),
  );

  it.effect("holds a committed response until the test acts on it", () =>
    Effect.gen(function* () {
      const { url, ids } = yield* setup;
      const faulty = yield* proxy(url, {
        rules: [{ match: /INSERT INTO t/, fault: "holdResponse" }],
      });
      const client = yield* connect(faulty.url);
      const pending = yield* Effect.tryPromise(() =>
        client.command({ query: "INSERT INTO t VALUES (1)" }),
      ).pipe(Effect.forkChild);
      const seen = yield* faulty.held(/INSERT INTO t/);
      // ClickHouse committed the row while the client still waits.
      expect(yield* ids).toEqual([1]);
      expect(seen.outcome).toBe("held");
      expect(pending.pollUnsafe()).toBeUndefined();
      yield* Fiber.interrupt(pending);
      // A request that was already answered resolves immediately.
      expect((yield* faulty.held(/INSERT INTO t/)).queryId).toBe(seen.queryId);
    }),
  );

  it.effect("fails a request before it reaches ClickHouse", () =>
    Effect.gen(function* () {
      const { url, ids } = yield* setup;
      const faulty = yield* proxy(url, {
        rules: [
          {
            match: /INSERT INTO t/,
            fault: { status: 503, body: "Unavailable" },
            once: true,
          },
          {
            match: (request) => request.sql.startsWith("DROP"),
            fault: "close",
          },
        ],
      });
      const client = yield* connect(faulty.url);
      const insert = Effect.tryPromise(() =>
        client.command({ query: "INSERT INTO t VALUES (1)" }),
      );
      const failure = yield* Effect.flip(insert);
      expect(String(failure.cause)).toContain("Unavailable");
      expect(yield* ids).toEqual([]);
      yield* Effect.flip(
        Effect.tryPromise(() => client.command({ query: "DROP TABLE t" })),
      );
      expect(yield* ids).toEqual([]);
      // The 503 rule fired once, so the retry reaches ClickHouse.
      yield* insert;
      expect(yield* ids).toEqual([1]);
      expect(
        faulty.requests.map(({ forwarded, outcome }) => [forwarded, outcome]),
      ).toEqual([
        [false, "answered"],
        [false, "closed"],
        [true, "relayed"],
      ]);
    }),
  );

  it.effect("holds a request until released, even after the client goes", () =>
    Effect.gen(function* () {
      const { url, ids } = yield* setup;
      const signal = () => {
        let fire!: () => void;
        const fired = new Promise<void>((resolve) => (fire = resolve));
        return { fire, fired };
      };
      const [first, second, release] = [signal(), signal(), signal()];
      const faulty = yield* proxy(url, {
        rules: [
          {
            match: /VALUES \(1\)/,
            fault: {
              holdRequest: () => {
                first.fire();
                return release.fired;
              },
            },
          },
          // Never released, so it never reaches ClickHouse.
          {
            match: /VALUES \(2\)/,
            fault: {
              holdRequest: () => {
                second.fire();
                return new Promise(() => {});
              },
            },
          },
        ],
      });
      const client = yield* connect(faulty.url);
      // Start an insert and abandon it once the proxy holds it.
      const abandon = (id: number, held: Promise<void>) =>
        Effect.promise(async () => {
          const controller = new AbortController();
          const insert = client
            .command({
              query: "INSERT INTO t VALUES (" + id + ")",
              abort_signal: controller.signal,
            })
            .then(
              () => "answered",
              () => "abandoned",
            );
          await held;
          controller.abort();
          return insert;
        });
      expect(yield* abandon(1, first.fired)).toBe("abandoned");
      expect(faulty.sent(/INSERT/)).toEqual([]);
      release.fire();
      yield* until(() => faulty.requests[0]!.outcome !== "pending");
      expect(yield* ids).toEqual([1]);
      expect(yield* abandon(2, second.fired)).toBe("abandoned");
      expect(yield* ids).toEqual([1]);
      expect(
        faulty.requests.map(({ forwarded, outcome }) => [forwarded, outcome]),
      ).toEqual([
        [true, expect.stringMatching(/^(lost|relayed)$/)],
        [false, "pending"],
      ]);
    }),
  );

  it.effect("cuts idle connections but not ones that receive progress", () =>
    Effect.gen(function* () {
      const { url } = yield* database;
      const faulty = yield* proxy(url, { idleMs: 1000 });
      const client = yield* connect(faulty.url);
      // Returns nothing for two seconds while reading one row every 250 ms.
      const slow = (progress: boolean) =>
        Effect.tryPromise(() =>
          client.query({
            query:
              "SELECT max(sleepEachRow(0.25)) AS x FROM numbers(8) SETTINGS max_block_size=1",
            format: "JSONEachRow",
            clickhouse_settings: progress
              ? {
                  send_progress_in_http_headers: 1,
                  http_headers_progress_interval_ms: "100",
                }
              : {},
          }),
        ).pipe(Effect.flatMap((result) => Effect.promise(() => result.json())));
      const [silent, chatty] = yield* Effect.all(
        [Effect.result(slow(false)), slow(true)],
        { concurrency: 2 },
      );
      expect(silent._tag).toBe("Failure");
      expect(chatty).toEqual([{ x: 0 }]);
      expect(faulty.requests.map((seen) => seen.outcome).sort()).toEqual([
        "cut",
        "relayed",
      ]);
    }),
  );

  it.effect("answers 414 to a URL over the cap", () =>
    Effect.gen(function* () {
      const { url } = yield* database;
      const faulty = yield* proxy(url, { maxUrlBytes: 1024 });
      const target = new URL(faulty.url);
      const authorization =
        "Basic " +
        btoa(
          decodeURIComponent(target.username) +
            ":" +
            decodeURIComponent(target.password),
        );
      target.username = target.password = "";
      const status = (sql: string) =>
        Effect.promise(async () => {
          const request = new URL("/", target);
          request.searchParams.set("query", sql);
          const response = await fetch(request, { headers: { authorization } });
          await response.arrayBuffer();
          return response.status;
        });
      expect(yield* status("SELECT 1")).toBe(200);
      expect(yield* status("SELECT '" + "x".repeat(1024) + "'")).toBe(414);
      expect(faulty.sent(/SELECT/)).toHaveLength(1);
    }),
  );
});
