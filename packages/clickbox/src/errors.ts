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
  /**
   * `not-sent` when no request was made. `uncertain` once one was, even if
   * ClickHouse returned an error, because some rows can still be stored.
   */
  readonly outcome: "not-sent" | "uncertain";
  readonly rows: readonly R[];
  /** The insert_deduplication_token of the request, if one was made. */
  readonly token: string | undefined;
  constructor(
    outcome: "not-sent" | "uncertain",
    rows: readonly R[],
    token: string | undefined,
    cause: unknown,
  ) {
    super(
      outcome === "not-sent"
        ? "The batch was not sent"
        : "The batch failed, and some or all of its rows may be stored",
      { cause },
    );
    this.outcome = outcome;
    this.rows = rows;
    this.token = token;
  }
}
/** Batches that failed while flush() or close() waited for them. */
export class FlushFailed<R = unknown> extends Error {
  readonly _tag = "FlushFailed";
  readonly failures: readonly BatchFailed<R>[];
  constructor(failures: readonly BatchFailed<R>[]) {
    super("Failed insert batches: " + failures.length, { cause: failures[0] });
    this.failures = failures;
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
