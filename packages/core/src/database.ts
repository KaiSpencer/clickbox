import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { Readable } from "node:stream";

export type FileFormat = "CSV" | "JSONEachRow" | "Parquet";
export class DatabaseError extends Schema.TaggedError<DatabaseError>()(
  "DatabaseError",
  {
    operation: Schema.String,
    reason: Schema.optional(Schema.String),
    cause: Schema.Unknown,
    // The name in an analyzed query that ClickHouse does not know.
    identifier: Schema.optional(Schema.String),
  },
) {}

export interface DatabaseShape {
  readonly rows: (
    sql: string,
    bindings?: Record<string, string | null>,
    http?: () => Promise<Record<string, unknown>>,
    queryId?: string,
  ) => Effect.Effect<unknown[], DatabaseError>;
  readonly command: (
    sql: string,
    queryId?: string,
    parameters?: Record<string, string>,
    synchronousMutation?: boolean,
  ) => Effect.Effect<void, DatabaseError>;
  readonly append: (
    table: string,
    event: Record<string, string>,
  ) => Effect.Effect<void, DatabaseError>;
  /** Every server has this, and embedded chDB does not. */
  readonly insert?: (
    table: string,
    values: Readable,
    format: FileFormat,
  ) => Effect.Effect<void, DatabaseError>;
  // The same connection, with these settings on every statement. Only a server
  // connection has it. `undefined` reads with the user's own value.
  readonly withSettings?: (
    settings: Record<string, string | undefined>,
  ) => DatabaseShape;
  // Whether the user has a privilege. `rows` is read-only, and ClickHouse then
  // denies every privilege that writes.
  readonly granted?: (grant: string) => Effect.Effect<boolean, DatabaseError>;
}
