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
import type { Query } from "clickbox";
import { ClickHouse, type QueryError } from "@clickbox/effect";
import { Effect, type Stream } from "effect";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
type Assert<T extends true> = T;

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

type Boundary = { id: bigint; bucket: number; value: string };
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
type Stats = { name: string; total: bigint };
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

declare const db: typeof ClickHouse.Service;
const result = db.query(byId, { id: 0n });
const stream = db.stream(byId, { id: 0n });
const totals = db.query(stats, { workspaceId: 42n });
const groups = db.stream(stats, { workspaceId: 42n });
// @ts-expect-error UInt64 workspace IDs require bigint
stats.run(client, { workspaceId: 42 });
// @ts-expect-error UInt64 counts cannot be assigned to number
export type NumericCount = Assert<Equal<StatsRow["total"], number>>;
// @ts-expect-error the projected alias replaces the function name
export type UnaliasedCount = StatsRow["count()"];
export type EffectContracts = [
  Assert<Equal<typeof totals, Effect.Effect<Stats[], QueryError>>>,
  Assert<Equal<typeof groups, Stream.Stream<Stats, QueryError>>>,
  Assert<Equal<typeof result, Effect.Effect<Boundary[], QueryError>>>,
  Assert<Equal<typeof stream, Stream.Stream<Boundary, QueryError>>>,
];
// @ts-expect-error Effect preserves UInt64 inputs
db.query(byId, { id: 1 });
const described = Effect.gen(function* () {
  const db = yield* ClickHouse;
  return yield* db.describe(getEvents);
});
type Description = Effect.Success<typeof described>;
export type SchemaRowCheck = Assert<
  Equal<Description["Row"]["Type"], Readonly<Row>>
>;
export type SchemaParamsCheck = Assert<
  Equal<Description["Params"]["Type"], Readonly<Params>>
>;

import summary from "./queries/event_summary.sql";
export type Summary = Assert<
  Equal<
    ReturnType<typeof summary.run>,
    Promise<{ label: string; total: bigint; mean: number; signed_id: bigint }[]>
  >
>;

import insertEvent, {
  type Params as InsertParams,
} from "./commands/insert-event.sql";
type EventInput = { id: bigint; workspaceId: bigint; name: string };
declare const event: EventInput;
const write = db.execute(insertEvent, event);
export type InsertContract = [
  Assert<Equal<typeof write, Effect.Effect<void, QueryError>>>,
  Assert<Equal<InsertParams, EventInput>>,
  Assert<Equal<typeof insertEvent, import("clickbox").Command<EventInput>>>,
  Assert<Equal<ReturnType<typeof insertEvent.execute>, Promise<void>>>,
];
// @ts-expect-error missing name
insertEvent.execute(client, { id: 1n, workspaceId: 42n });
// @ts-expect-error writes have no rows
insertEvent.run(client, {});
// @ts-expect-error UInt64 needs bigint
db.execute(insertEvent, { id: 1, workspaceId: 42n, name: "sent" });
// @ts-expect-error reads cannot be executed as commands
db.execute(getEvents, { workspaceId: 42n });
// @ts-expect-error writes cannot be queried
db.query(insertEvent, event);
