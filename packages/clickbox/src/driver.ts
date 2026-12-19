import { ClickHouseError } from "@clickhouse/client";
import { DatabaseRejected, TransportError } from "./errors.ts";
export function driverError(cause: unknown, signal?: AbortSignal): never {
  signal?.throwIfAborted();
  if (cause instanceof ClickHouseError)
    throw new DatabaseRejected("ClickHouse rejected the query", { cause });
  throw new TransportError("ClickHouse request failed", { cause });
}
