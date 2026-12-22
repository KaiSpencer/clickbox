export class InvalidParameter extends TypeError {
  readonly _tag = "InvalidParameter";
}
export class UnsupportedType extends Error {
  readonly _tag = "UnsupportedType";
}
export class DatabaseRejected extends Error {
  readonly _tag = "DatabaseRejected";
}
export class TransportError extends Error {
  readonly _tag = "TransportError";
}
export class MalformedResponse extends Error {
  readonly _tag = "MalformedResponse";
}
/**
 * A batch from an insert writer that did not complete. The writer never sends
 * it again. `rows` holds the values that were encoded for ClickHouse.
 */
export class BatchFailed<R = unknown> extends Error {
  readonly _tag = "BatchFailed";
  constructor(
    /**
     * `not-sent` when no request was made. `uncertain` once one was, even if
     * ClickHouse returned an error, because some rows can still be stored.
     */
    readonly outcome: "not-sent" | "uncertain",
    readonly rows: readonly R[],
    /** The insert_deduplication_token of the request, if one was made. */
    readonly token: string | undefined,
    cause: unknown,
  ) {
    super(
      outcome === "not-sent"
        ? "The batch was not sent"
        : "The batch failed, and some or all of its rows may be stored",
      { cause },
    );
  }
}
/** Batches that failed while flush() or close() waited for them. */
export class FlushFailed<R = unknown> extends Error {
  readonly _tag = "FlushFailed";
  constructor(readonly failures: readonly BatchFailed<R>[]) {
    super(failures.length + " insert batches failed", {
      cause: failures[0],
    });
  }
}
export class WriterClosed extends Error {
  readonly _tag = "WriterClosed";
}
export type QueryError =
  | InvalidParameter
  | UnsupportedType
  | DatabaseRejected
  | TransportError
  | MalformedResponse;
export function isQueryError(error: unknown): error is QueryError {
  return (
    error instanceof InvalidParameter ||
    error instanceof UnsupportedType ||
    error instanceof DatabaseRejected ||
    error instanceof TransportError ||
    error instanceof MalformedResponse
  );
}
