import { randomUUID } from "node:crypto";
import {
  ClickHouseError,
  EXCEPTION_TAG_HEADER_NAME,
  extractErrorAtTheEndOfChunk,
  parseError,
} from "@clickhouse/client";
import { DatabaseRejected, TransportError } from "./errors.ts";
export function driverError(cause: unknown, signal?: AbortSignal): never {
  signal?.throwIfAborted();
  if (cause instanceof ClickHouseError) {
    // Clickbox sends settings that the caller does not see.
    const setting =
      /^(?:SETTING_CONSTRAINT_VIOLATION|READONLY)$/.test(cause.type ?? "") &&
      /\b[Ss]etting '?(\w+)(' cannot be disabled\b)?|'(\w+)' setting/.exec(
        cause.message,
      );
    throw new DatabaseRejected(
      "ClickHouse rejected the query" +
        (setting
          ? (setting[2] &&
            /^(enable|allow_experimental)_analyzer$/.test(setting[1] ?? "")
              ? ". The server does not allow turning off the setting "
              : ". This account may not change the setting ") +
            (setting[1] ?? setting[3])
          : ""),
      { cause },
    );
  }
  throw new TransportError("ClickHouse request failed", { cause });
}

// SQL imports carry a hash of their file. ClickHouse refuses a second running
// query with the same ID, so every request needs a new one. Never send any
// other value, such as a path that a caller keeps on its own statement object.
export const queryId = (sourceHash?: string) =>
  typeof sourceHash === "string" && /^[0-9a-f]{16}$/.test(sourceHash)
    ? { query_id: "clickbox-" + sourceHash + "-" + randomUUID() }
    : {};

const marker = "\r\n__exception__\r\n";
export const exceptionTag = (headers: Record<string, unknown> | undefined) => {
  const tag = headers?.[EXCEPTION_TAG_HEADER_NAME];
  return typeof tag === "string" && tag ? tag : undefined;
};

// ClickHouse 25.11+ ends a failed 200 response with an exception block that
// opens with a random per-response tag. Without the tag a marker could be
// String data, so the caller passes such responses through unchanged.
export async function* withoutException(
  source: AsyncIterable<Buffer>,
  tag: string,
) {
  const open = Buffer.from(marker + tag);
  const close = Buffer.from(tag + marker);
  let held: Buffer | undefined;
  let block: Buffer | undefined;
  try {
    for await (let chunk of source) {
      if (block) {
        block = Buffer.concat([block, chunk]);
      } else {
        if (held) chunk = Buffer.concat([held, chunk]);
        held = undefined;
        const at = chunk.indexOf(open);
        if (at >= 0) {
          if (at) yield chunk.subarray(0, at);
          block = chunk.subarray(at);
        } else {
          // Hold back the shortest tail that could still start the block.
          const keep = opening(chunk, open);
          if (keep) held = chunk.subarray(chunk.length - keep);
          if (!keep) yield chunk;
          else if (chunk.length > keep)
            yield chunk.subarray(0, chunk.length - keep);
          continue;
        }
      }
      // The server caps the block at 16 KiB, then breaks the connection.
      if (
        (block.length > open.length &&
          block.subarray(-close.length).equals(close)) ||
        block.length > 16384
      )
        break;
    }
  } catch (cause) {
    if (!block) throw cause;
  }
  if (block) throw serverError(block, tag, close);
  if (held) yield held;
}

function opening(chunk: Buffer, open: Buffer) {
  for (let i = Math.max(0, chunk.length - open.length + 1); ; i++) {
    i = chunk.indexOf(13, i);
    if (i < 0) return 0;
    if (open.subarray(0, chunk.length - i).equals(chunk.subarray(i)))
      return chunk.length - i;
  }
}

// A truncated block still names the server error when its message arrived.
function serverError(block: Buffer, tag: string, close: Buffer) {
  if (block.subarray(-close.length).equals(close))
    return extractErrorAtTheEndOfChunk(block, tag);
  const error = parseError(
    block
      .subarray(marker.length + tag.length)
      .toString()
      .trim(),
  );
  return error instanceof ClickHouseError
    ? error
    : Error("Incomplete ClickHouse exception block", { cause: error });
}
