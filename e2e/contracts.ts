import type { ClickHouseClient } from "@clickhouse/client";
import getEvents, { type Row, type Params } from "./queries/get_events.sql";

import stats, {
  type Row as StatsRow,
  type Params as StatsParams,
} from "./queries/get-stats.sql";
import ranked from "./queries/ranked-events.sql";
import count from "./queries/count-events.sql";
import alias, {
  type Row as AliasRow,
  type Params as AliasParams,
} from "./queries/get_events_alias.sql";
import repeated, {
  type Row as RepeatedRow,
  type Params as RepeatedParams,
} from "./queries/repeated.sql";
import byId, {
  type Row as IdRow,
  type Params as IdParams,
} from "./queries/by_id.sql";
import byBucket, {
  type Row as BucketRow,
  type Params as BucketParams,
} from "./queries/by_bucket.sql";
import byValue, {
  type Row as ValueRow,
  type Params as ValueParams,
} from "./queries/by_value.sql";
import type { BatchFailed, Query, Writer } from "clickbox";

export type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
export type Assert<T extends true> = T;

// Compiler-only negative examples. An untyped query makes these directives fail.
declare const client: ClickHouseClient;
// @ts-expect-error UInt64 inputs must be bigint
getEvents.run(client, { workspaceId: 42 });
// @ts-expect-error workspaceId is required
getEvents.run(client, {});
// @ts-expect-error unexpected result field
export type Missing = Row["missing"];

export type StreamCheck = Assert<
  Equal<ReturnType<typeof getEvents.stream>, AsyncIterable<Row>>
>;
// @ts-expect-error streamed queries require the same bigint input
getEvents.stream(client, { workspaceId: 42 });

export type Boundary = { id: bigint; bucket: number; value: string };
type IsAny<T> = 0 extends 1 & T ? true : false;
type Contract<Q, P, R, ExpectedP, ExpectedR> = [
  IsAny<Q>,
  IsAny<P>,
  IsAny<R>,
  IsAny<P[keyof P]>,
  IsAny<R[keyof R]>,
  Equal<Q, Query<ExpectedP, ExpectedR>>,
  Equal<P, ExpectedP>,
  Equal<R, ExpectedR>,
] extends [false, false, false, false, false, true, true, true]
  ? true
  : false;
export type Stats = { name: string; total: bigint };
type Workspace = { workspaceId: bigint };
export type Contracts = [
  Assert<Contract<typeof stats, StatsParams, StatsRow, Workspace, Stats>>,
  Assert<
    Equal<typeof ranked, Query<Workspace, { label: string; total: bigint }>>
  >,
  Assert<Equal<typeof count, Query<Workspace, { total: bigint }>>>,
  Assert<Equal<ReturnType<typeof stats.run>, Promise<Stats[]>>>,
  Assert<Equal<ReturnType<typeof stats.stream>, AsyncIterable<Stats>>>,
  Assert<
    Contract<
      typeof getEvents,
      Params,
      Row,
      { workspaceId: bigint },
      { id: bigint; name: string }
    >
  >,
  Assert<
    Contract<
      typeof alias,
      AliasParams,
      AliasRow,
      { workspaceId: bigint },
      { id: bigint; label: string }
    >
  >,
  Assert<
    Contract<
      typeof repeated,
      RepeatedParams,
      RepeatedRow,
      { key: bigint },
      { id: bigint }
    >
  >,
  Assert<Contract<typeof byId, IdParams, IdRow, { id: bigint }, Boundary>>,
  Assert<
    Contract<
      typeof byBucket,
      BucketParams,
      BucketRow,
      { bucket: number },
      Boundary
    >
  >,
  Assert<
    Contract<typeof byValue, ValueParams, ValueRow, { value: string }, Boundary>
  >,
  Assert<Equal<ReturnType<typeof byId.run>, Promise<Boundary[]>>>,
  Assert<Equal<ReturnType<typeof byBucket.stream>, AsyncIterable<Boundary>>>,
];

// @ts-expect-error the alias replaces name
export type Stale = AliasRow["name"];
// @ts-expect-error UInt32 inputs use number
byBucket.run(client, { bucket: 1n });
// @ts-expect-error String inputs cannot be numbers
byValue.stream(client, { value: 42 });

// @ts-expect-error UInt64 workspace IDs require bigint
stats.run(client, { workspaceId: 42 });
// @ts-expect-error UInt64 counts cannot be assigned to number
export type NumericCount = Assert<Equal<StatsRow["total"], number>>;
// @ts-expect-error the projected alias replaces the function name
export type UnaliasedCount = StatsRow["count()"];

import summary from "./queries/event_summary.sql";
export type Summary = Assert<
  Equal<
    ReturnType<typeof summary.run>,
    Promise<{ label: string; total: bigint; mean: number; signed_id: bigint }[]>
  >
>;

import byStatus, {
  type Row as StatusRow,
  type Params as StatusParams,
} from "./queries/by_status.sql";
export type EnumContract = Assert<
  Contract<
    typeof byStatus,
    StatusParams,
    StatusRow,
    {
      workspaceId: bigint;
      status: "sent" | "failed" | "delivered";
      previous: "failed" | "sent" | null;
      statuses: ReadonlyArray<"failed" | "sent">;
    },
    { id: bigint; name: string; wanted: string }
  >
>;
const rest = { previous: null, statuses: [], workspaceId: 7n } as const;
byStatus.run(client, { ...rest, status: "sent" });
// @ts-expect-error only the listed names are allowed
byStatus.run(client, { ...rest, status: "queued" });

import insertEvent, {
  type Params as InsertParams,
} from "./commands/insert-event.sql";
type EventInput = { id: bigint; workspaceId: bigint; name: string };
export type InsertContract = [
  Assert<Equal<InsertParams, EventInput>>,
  Assert<Equal<typeof insertEvent, import("clickbox").Command<EventInput>>>,
  Assert<Equal<ReturnType<typeof insertEvent.execute>, Promise<void>>>,
];
// @ts-expect-error missing name
insertEvent.execute(client, { id: 1n, workspaceId: 42n });
// @ts-expect-error writes have no rows
insertEvent.run(client, {});

import expanded, {
  type Row as ExpandedRow,
  type Params as ExpandedParams,
} from "./queries/types.sql";
type NativeRow = {
  cost: readonly [string, string];
  prices: ReadonlyArray<string | null>;
  instants: ReadonlyArray<string>;
  active: boolean;
  uid: string;
  score: number;
  label: string | null;
  day: string;
  historic: string;
  created: string;
  received: string;
  amount: string;
  ids: ReadonlyArray<bigint | null>;
  pair: readonly [string, bigint];
  point: { readonly x: number; readonly y: number };
  counts: ReadonlyArray<readonly [string, bigint | null]>;
};
export type ExpandedContract = Assert<Equal<ExpandedRow, NativeRow>>;
declare const params: ExpandedParams;
expanded.run(client, params);
// @ts-expect-error Decimal requires exact text
expanded.run(client, { ...params, amount: 1 });
// @ts-expect-error Nullable is required
expanded.run(client, { ...params, label: undefined });
// @ts-expect-error Tuple requires two values
expanded.run(client, { ...params, pair: ["x"] });

import insertEvents, {
  type Row as EventRow,
} from "./commands/insert-events.sql";
export type BulkContract = Assert<
  Equal<EventRow, { id: bigint; workspace_id: bigint; name: string }>
>;
declare const batch: readonly EventRow[];
insertEvents.insert(client, batch);
insertEvents.insert(client, batch, AbortSignal.timeout(1_000));
insertEvents.insert(client, batch, {
  asyncInsert: true,
  signal: AbortSignal.timeout(1_000),
});
// @ts-expect-error Unknown option
insertEvents.insert(client, batch, { async: true });
const eventWriter = insertEvents.writer(client, {
  onBatchFailed: ({ rows }) => {
    const failed: readonly EventRow[] = rows;
    void failed;
  },
});
void eventWriter.add(batch);
void eventWriter.write({ id: 1n, workspace_id: 1n, name: "sent" });
// @ts-expect-error Wrong integer representation
void eventWriter.add({ id: 1, workspace_id: 1n, name: "sent" });
insertEvents.writer(client, {
  // @ts-expect-error The rows have no email
  onBatchFailed: (_failure: BatchFailed<EventRow & { email: string }>) => {},
});
// @ts-expect-error This would allow rows without the other columns
const partialWriter: Writer<Pick<EventRow, "id">> = eventWriter;
void partialWriter;
// @ts-expect-error Failures must be handled
insertEvents.writer(client, {});
// @ts-expect-error Each listed column is required
insertEvents.insert(client, [{ id: 1n, name: "sent" }]);
// @ts-expect-error Wrong integer representation
insertEvents.insert(client, [{ id: 1, workspace_id: 1n, name: "sent" }]);
