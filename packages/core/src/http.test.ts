import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { expect, test, vi } from "vitest";
import { connect, patient } from "./http.ts";
import { connectionHint, Database } from "./index.ts";

const hint = (url: string) => {
  try {
    void connect(url, true).close();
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

test("only a quiet client ignores log_level", () => {
  const lines: string[] = [];
  const spies = (["debug", "info", "warn", "error"] as const).map((method) =>
    vi
      .spyOn(console, method)
      .mockImplementation((text: string) => void lines.push(text)),
  );
  const open = (url: string, quiet: boolean) => {
    lines.length = 0;
    void connect("http://127.0.0.1:8123/db" + url, quiet).close();
    return lines.join("\n");
  };
  try {
    expect(open("?log_level=TRACE", true)).toBe("");
    expect(open("?log_level=INFO&request_timeout=5000", true)).toBe("");
    expect(open("?log_level=INFO", false)).toContain(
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
      Effect.sync(() => connect("http://127.0.0.1:" + port, true)),
      (client) => Effect.promise(() => client.close()),
    );
    const error = yield* Database.use((db) => db.rows("SELECT 1")).pipe(
      Effect.flip,
      Effect.provide(Database.borrow(client)),
    );
    expect(error.reason).toBe("CANNOT_PARSE_IPV4");
  }),
);
