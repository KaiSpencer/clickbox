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
