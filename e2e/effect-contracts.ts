import { ClickHouse, type QueryError } from "@clickbox/effect";
import { Effect, type Stream } from "effect";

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
