import type { ClickHouseClient } from "@clickhouse/client";
import type { Readable } from "node:stream";
import type { FileFormat } from "./database.ts";

/**
 * Send the bytes of a data file as they are. The client's own `insert` takes
 * JSON only as parsed objects.
 */
export const sendRows = (
  client: ClickHouseClient,
  table: string,
  values: Readable,
  format: FileFormat,
  abort_signal: AbortSignal,
  clickhouse_settings: Record<string, string | number>,
) =>
  client
    .exec({
      query: "INSERT INTO " + table + " FORMAT " + format,
      values,
      abort_signal,
      clickhouse_settings,
    })
    .then(
      ({ stream, summary }) =>
        // The connection is free again only once the answer has been read.
        new Promise<{ summary: typeof summary }>((resolve, reject) => {
          stream.once("end", () => resolve({ summary }));
          stream.once("error", reject);
          stream.resume();
        }),
    );
