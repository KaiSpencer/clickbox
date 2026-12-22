import {
  type BatchFailed,
  ClickHouse,
  type FlushFailed,
  type QueryError,
  type Writer,
  type WriterClosed,
} from "clickbox/effect";
import type { InvalidParameter } from "clickbox";
import { Effect, type Scope, type Stream } from "effect";

import type { Assert, Equal, Boundary, Stats } from "./contracts.ts";
import getEvents, { type Row, type Params } from "./queries/get_events.sql";
import byId from "./queries/by_id.sql";
import stats from "./queries/get-stats.sql";

declare const db: typeof ClickHouse.Service;
const result = db.query(byId, { id: 0n });
const stream = db.stream(byId, { id: 0n });
const totals = db.query(stats, { workspaceId: 42n });
const groups = db.stream(stats, { workspaceId: 42n });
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

import insertEvent, {
  type Params as InsertParams,
} from "./commands/insert-event.sql";
declare const event: InsertParams;
const write = db.execute(insertEvent, event);
export type WriteContract = Assert<
  Equal<typeof write, Effect.Effect<void, QueryError>>
>;
// @ts-expect-error UInt64 needs bigint
db.execute(insertEvent, { id: 1, workspaceId: 42n, name: "sent" });
// @ts-expect-error reads cannot be executed as commands
db.execute(getEvents, { workspaceId: 42n });
// @ts-expect-error writes cannot be queried
db.query(insertEvent, event);

import insertEvents from "./commands/insert-events.sql";
const batch = db.insert(insertEvents, [
  { id: 1n, workspace_id: 2n, name: "sent" },
]);
export type BulkWriteContract = Assert<
  Equal<typeof batch, Effect.Effect<void, QueryError>>
>;
db.insert(insertEvents, [], { asyncInsert: true });
// @ts-expect-error Effect interrupts the request itself
db.insert(insertEvents, [], { signal: AbortSignal.timeout(1_000) });
// @ts-expect-error Effect preserves the inferred row
db.insert(insertEvents, [{ id: 1, workspace_id: 2n, name: "sent" }]);

import type { Row as EventRow } from "./commands/insert-events.sql";
declare const save: (
  failure: BatchFailed<EventRow>,
) => Effect.Effect<void, never, ClickHouse>;
const opened = db.writer(insertEvents, { onBatchFailed: save });
declare const eventWriter: Writer<EventRow>;
const confirmed = eventWriter.write({ id: 1n, workspace_id: 2n, name: "sent" });
export type WriterContracts = [
  Assert<
    Equal<
      typeof opened,
      Effect.Effect<
        Writer<EventRow>,
        InvalidParameter,
        ClickHouse | Scope.Scope
      >
    >
  >,
  Assert<
    Equal<
      typeof confirmed,
      Effect.Effect<void, QueryError | WriterClosed | BatchFailed<EventRow>>
    >
  >,
  Assert<
    Equal<typeof eventWriter.flush, Effect.Effect<void, FlushFailed<EventRow>>>
  >,
];
// @ts-expect-error Effect preserves the inferred row
eventWriter.add({ id: 1, workspace_id: 2n, name: "sent" });
// @ts-expect-error Failures must be handled
db.writer(insertEvents, {});
const scopedHandler = db.writer(insertEvents, {
  onBatchFailed: () => Effect.acquireRelease(Effect.void, () => Effect.void),
});
export type ScopedHandlerContract = Assert<
  Equal<
    typeof scopedHandler,
    Effect.Effect<Writer<EventRow>, InvalidParameter, Scope.Scope>
  >
>;
// @ts-expect-error The handler has no caller to fail to
db.writer(insertEvents, { onBatchFailed: () => Effect.fail("lost") });
