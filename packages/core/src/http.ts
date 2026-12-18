import { createClient, ClickHouseLogLevel } from "@clickhouse/client";

// Keep the HTTP driver in a separate chunk for offline tooling.
export function connect(url: string, quiet: boolean) {
  return createClient({
    url,
    log: quiet ? { level: ClickHouseLogLevel.OFF } : undefined,
  });
}
