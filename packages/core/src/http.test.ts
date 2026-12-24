import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createClient, type ClickHouseClient } from "@clickhouse/client";
import { it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { TestClock } from "effect/testing";
import { expect, test, vi } from "vitest";
import { connect, patient } from "./http.ts";
import {
  connectionHint,
  Database,
  DatabaseError,
  readSettings,
  refusedSetting,
} from "./index.ts";

const hint = (url: string) => {
  try {
    void connect(url).close();
  } catch (cause) {
    return connectionHint(cause);
  }
  return "accepted";
};

test("names a rejected URL parameter without repeating any value", () => {
  const base = "http://default:secret@127.0.0.1:8123/db";
  expect(hint(base)).toBe("accepted");
  expect(hint(base + "?request_timout=5000&compresion=1")).toBe(
    "Unknown CLICKBOX_URL parameters: request_timout, compresion.",
  );
  expect(hint(base + "?request_timeout=secret")).toBe(
    "Invalid CLICKBOX_URL value for request_timeout.",
  );
  expect(hint(base + "?request_timeout=-1")).toBe(
    "Invalid CLICKBOX_URL value for request_timeout.",
  );
  for (const url of ["default:secret@127.0.0.1", "ftp://secret@127.0.0.1"])
    expect(hint(url)).toBe(
      "Expected CLICKBOX_URL as http[s]://user:password@host:port/database.",
    );
  expect(connectionHint(new Error("socket hang up"))).toBeUndefined();
  expect(connectionHint("secret")).toBeUndefined();
});

test("a client ignores log_level", () => {
  const lines: string[] = [];
  const spies = (["debug", "info", "warn", "error"] as const).map((method) =>
    vi
      .spyOn(console, method)
      .mockImplementation((text: string) => void lines.push(text)),
  );
  const open = (url: string, client: (url: string) => ClickHouseClient) => {
    lines.length = 0;
    void client("http://127.0.0.1:8123/db" + url).close();
    return lines.join("\n");
  };
  try {
    expect(open("?log_level=TRACE", connect)).toBe("");
    expect(open("?log_level=INFO&request_timeout=5000", connect)).toBe("");
    // The driver itself does not.
    expect(open("?log_level=INFO", (url) => createClient({ url }))).toContain(
      "Log level is set to INFO",
    );
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  // Other parameters are still checked, and sent to the driver.
  expect(hint("http://127.0.0.1/?log_level=INFO&request_timout=1")).toBe(
    "Unknown CLICKBOX_URL parameters: request_timout.",
  );
});

test("keeps driver defaults unless a statement may run for a long time", () => {
  expect(patient()).toEqual({});
  expect(patient(3_600_000)).toEqual({
    request_timeout: 3_600_000,
    max_response_headers_size: 1024 * 1024,
    clickhouse_settings: {
      send_progress_in_http_headers: 1,
      http_headers_progress_interval_ms: "10000",
    },
  });
});

it.live("keeps ClickHouse error names that contain digits", () =>
  Effect.gen(function* () {
    const server = yield* Effect.acquireRelease(
      Effect.callback<Server>((resume) => {
        const server = createServer((_, response) => {
          response.statusCode = 400;
          response.end(
            "Code: 675. DB::Exception: Cannot parse IPv4. (CANNOT_PARSE_IPV4) (version 26.8.1.1 (official build))",
          );
        });
        server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
      }),
      (server) =>
        Effect.callback<void>((resume) => {
          server.close(() => resume(Effect.void));
        }),
    );
    const { port } = server.address() as AddressInfo;
    const client = yield* Effect.acquireRelease(
      Effect.sync(() => connect("http://127.0.0.1:" + port)),
      (client) => Effect.promise(() => client.close()),
    );
    const error = yield* Database.use((db) => db.rows("SELECT 1")).pipe(
      Effect.flip,
      Effect.provide(Database.borrow(client)),
    );
    expect(error.reason).toBe("CANNOT_PARSE_IPV4");
  }),
);

// Answers with one row, or with what `answer` returns, and records the requests.
const recording = Effect.fnUntraced(function* (
  answer: (params: URLSearchParams) => [code: string, text: string] | undefined,
) {
  const seen: URLSearchParams[] = [];
  const server = createServer((request, response) => {
    const { searchParams } = new URL(request.url!, "http://localhost");
    seen.push(searchParams);
    const error = answer(searchParams);
    if (error?.[0] === "cut") return void request.socket.destroy();
    request.resume();
    if (!error) return void response.end('{"a":1}\n');
    response.writeHead(500);
    response.end(`Code: 36. DB::Exception: ${error[1]}. (${error[0]})`);
  });
  yield* Effect.acquireRelease(
    Effect.promise(
      () => new Promise<void>((done) => server.listen(0, "127.0.0.1", done)),
    ),
    () =>
      Effect.sync(() => {
        server.closeAllConnections();
        server.close();
      }),
  );
  const { port } = server.address() as AddressInfo;
  const client = yield* Effect.acquireRelease(
    Effect.sync(() =>
      connect(
        `http://127.0.0.1:${port}/?clickhouse_setting_filter=x&clickhouse_setting_final=1&clickhouse_setting_limit=5`,
      ),
    ),
    (client) => Effect.promise(() => client.close()),
  );
  const db = yield* Database.pipe(Effect.provide(Database.borrow(client)));
  return { db, seen };
});

it.live("sends the safe settings with reads only", () =>
  Effect.gen(function* () {
    const { db, seen } = yield* recording(() => undefined);
    yield* db.rows("SELECT 1");
    yield* db.granted!("SELECT ON t");
    for (const params of seen) {
      for (const [name, value] of Object.entries(readSettings))
        expect(params.getAll(name), name).toEqual([value]);
      // An older server does not know these.
      expect(params.has("page")).toBe(false);
      expect(params.has("filter")).toBe(false);
    }
    yield* db.withSettings!({ final: undefined, limit: "3" }).rows("SELECT 1");
    // The one of the connection.
    expect(seen[2]!.get("final")).toBe("1");
    expect(seen[2]!.get("limit")).toBe("3");
    yield* db.command("INSERT INTO t SELECT 1");
    yield* db.append("t", { a: "1" });
    for (const params of seen.slice(3)) {
      expect(params.get("limit")).toBe("5");
      expect(params.has("offset")).toBe(false);
    }
    expect(seen).toHaveLength(5);
  }).pipe(Effect.scoped),
);

it.live("reads again without a page only for the error about it", () =>
  Effect.gen(function* () {
    const paged = yield* recording((params) =>
      params.has("page")
        ? undefined
        : [
            "BAD_ARGUMENTS",
            "Setting `page` requires `limit` to be set (got page=1, limit=0)",
          ],
    );
    expect(yield* paged.db.rows("SELECT 1")).toEqual([{ a: 1 }]);
    expect(paged.seen.map((params) => params.get("page"))).toEqual([null, "0"]);
    for (const error of [
      ["BAD_ARGUMENTS", "Something else"],
      ["SETTING_CONSTRAINT_VIOLATION", "Setting limit should not be changed"],
      ["cut", ""],
    ] as [string, string][]) {
      const { db, seen } = yield* recording(() => error);
      const failure = yield* Effect.flip(db.rows("SELECT 1"));
      expect(failure.reason).toBe(error[0] === "cut" ? undefined : error[0]);
      expect(seen).toHaveLength(1);
    }
  }).pipe(Effect.scoped),
);

test("names the setting, its value and where to change it", () => {
  const refused = (operation: string, message: string, reason?: string) =>
    refusedSetting(
      new DatabaseError({
        operation,
        reason: reason ?? "SETTING_CONSTRAINT_VIOLATION",
        cause: new Error(message),
      }),
    );
  const limit = "Setting limit should not be changed";
  expect(refused("query", limit)).toMatch(
    /Set limit = '0' for the account or in its settings profile/,
  );
  expect(
    refused(
      "query",
      "Cannot modify 'offset' setting in readonly mode",
      "READONLY",
    ),
  ).toMatch(/Set offset = '0' for the account/);
  // A statement of the user can set a limit too.
  expect(refused("command", limit)).not.toContain("'0'");
  expect(refused("query", limit, "BAD_ARGUMENTS")).toBeUndefined();
  expect(
    refused(
      "query",
      "Setting log_comment shouldn't be 'Setting 'enable_analyzer' cannot be disabled'",
    ),
  ).toMatch(/does not let this account change the setting log_comment/);
  // From 26.9. No account can change this.
  for (const name of ["enable_analyzer", "allow_experimental_analyzer"])
    expect(
      refused(
        "query",
        `Setting '${name}' cannot be disabled: the analyzer is mandatory since v26.9 and the old query analysis is no longer supported.`,
      ),
    ).toMatch(new RegExp(`does not accept ${name} = 0. Remove it`));
});

// Runs a query on a connection of its own. The server treats the first request
// as `first` says.
const opened = Effect.fnUntraced(function* (
  first: (response: ServerResponse) => void,
  arrived = () => {},
) {
  let requests = 0;
  const server = createServer((request, response) => {
    request.resume();
    if (requests++) return void response.end('{"a":1}\n');
    first(response);
    arrived();
  });
  yield* Effect.acquireRelease(
    Effect.promise(
      () => new Promise<void>((done) => server.listen(0, "127.0.0.1", done)),
    ),
    () =>
      Effect.sync(() => {
        server.closeAllConnections();
        server.close();
      }),
  );
  const { port } = server.address() as AddressInfo;
  const result = yield* Effect.flatMap(Database, (db) =>
    // As a caller that words the errors of its reads itself.
    db.rows("SELECT 2").pipe(Effect.mapError(() => "its own words")),
  ).pipe(
    Effect.provide(Database.connection(undefined, "read")),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromEnvRecord({
        CLICKBOX_URL: `http://127.0.0.1:${port}/?max_open_connections=1`,
      }),
    ),
    Effect.result,
  );
  return { result, requests };
});
const failing = (code: string, text: string) => (response: ServerResponse) => {
  response.writeHead(500);
  response.end(`Code: 1. DB::Exception: ${text}. (${code})`);
};

it.live("stops a new connection only if the server refuses a setting", () =>
  Effect.gen(function* () {
    const refused = yield* opened(
      failing(
        "SETTING_CONSTRAINT_VIOLATION",
        "Setting limit should not be changed",
      ),
    );
    expect(refused).toMatchObject({
      result: {
        failure: { operation: "query", reason: "SETTING_CONSTRAINT_VIOLATION" },
      },
      requests: 1,
    });
    // The first real request decides about every other error.
    for (const first of [
      failing("AUTHENTICATION_FAILED", "wrong password"),
      failing("BAD_ARGUMENTS", "Setting limit is odd"),
      (response: ServerResponse) => void response.socket!.destroy(),
    ])
      expect(yield* opened(first)).toMatchObject({
        result: { success: [{ a: 1 }] },
        requests: 2,
      });
  }).pipe(Effect.scoped),
);

for (const [name, first] of [
  ["nothing", () => {}],
  // The headers and a part of the body.
  ["half an answer", (response: ServerResponse) => response.write('{"a":')],
] as const)
  it.effect(`waits 5 seconds for a server that sends ${name}`, () =>
    Effect.gen(function* () {
      const { promise, resolve } = Promise.withResolvers<void>();
      const fiber = yield* Effect.forkChild(opened(first, resolve));
      yield* Effect.promise(() => promise);
      // Let the client read what is there.
      yield* Effect.promise(() => new Promise((done) => setTimeout(done, 100)));
      yield* TestClock.adjust("5 seconds");
      expect(yield* Fiber.join(fiber)).toMatchObject({
        result: { success: [{ a: 1 }] },
        requests: 2,
      });
    }).pipe(Effect.scoped),
  );
