import { createClient, ClickHouseLogLevel } from "@clickhouse/client";

// Keep the HTTP driver in a separate chunk for offline tooling.
// Migrations and backfills must not time out while the server still runs
// them. Progress headers keep sockets and load balancers active and 1 MiB
// of headers covers about 11 hours. URL parameters override these values.
export function connect(url: string, quiet: boolean, long = false) {
  return createClient({
    url,
    log: quiet ? { level: ClickHouseLogLevel.OFF } : undefined,
    ...(long && {
      request_timeout: 3_600_000,
      max_response_headers_size: 1024 * 1024,
      clickhouse_settings: {
        send_progress_in_http_headers: 1,
        http_headers_progress_interval_ms: "10000",
      },
    }),
  });
}
