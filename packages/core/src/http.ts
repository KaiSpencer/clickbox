import { createClient, ClickHouseLogLevel } from "@clickhouse/client";

// Keep the HTTP driver in a separate chunk for offline tooling.
// Migrations and backfills must not time out while the server still runs
// them. Progress headers keep sockets and load balancers active and 1 MiB
// of headers covers about 11 hours. URL parameters override these values.
export const patient = (timeout?: number) =>
  timeout === undefined
    ? {}
    : {
        request_timeout: timeout,
        max_response_headers_size: 1024 * 1024,
        clickhouse_settings: {
          send_progress_in_http_headers: 1 as const,
          http_headers_progress_interval_ms: "10000",
        },
      };
export function connect(url: string, quiet: boolean, timeout?: number) {
  return createClient({
    url,
    log: quiet ? { level: ClickHouseLogLevel.OFF } : undefined,
    ...patient(timeout),
  });
}
