import { createClient } from "@clickhouse/client";

// Keep the HTTP driver in a separate chunk for offline tooling.
export function connect(url: string) {
  return createClient({ url });
}
