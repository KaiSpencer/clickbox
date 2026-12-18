import type { ClickHouseClient } from "@clickhouse/client";
import getEvents, { type Row, type Params } from "./queries/get_events.sql";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
type Assert<T extends true> = T;
export type RowCheck = Assert<Equal<Row, { id: bigint; name: string }>>;
export type ParamsCheck = Assert<Equal<Params, { workspaceId: bigint }>>;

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

import { Effect } from "effect";
import { ClickHouse } from "@clickbox/effect";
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
