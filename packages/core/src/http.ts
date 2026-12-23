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
// The driver lets URL parameters override its options.
export function withoutParameters(text: string, ignored: RegExp) {
  if (!URL.canParse(text)) return text;
  const url = new URL(text);
  const names = [...url.searchParams.keys()].filter((name) =>
    ignored.test(name),
  );
  if (!names.length) return text;
  for (const name of names) url.searchParams.delete(name);
  return url.href;
}
// Driver logs quote server errors, which contain SQL and parameter values, and
// some go to stdout. Quiet clients stay quiet even with log_level in the URL,
// which an application can share with the CLI.
export function connect(url: string, quiet: boolean, timeout?: number) {
  return createClient({
    url: quiet ? withoutParameters(url, /^log_level$/) : url,
    log: quiet ? { level: ClickHouseLogLevel.OFF } : undefined,
    ...patient(timeout),
  });
}
