import { expect, test } from "vitest";
import { connect, patient } from "./http.ts";
import { connectionHint } from "./index.ts";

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
