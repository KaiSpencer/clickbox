import type { Value } from "clickbox/sql";
type Args = Record<string, Value>;
export const bindings: Record<
  string,
  { inputs: Record<string, string>; params: Args; native?: Args }
> = {
  "observation-page": {
    inputs: { project: "String", size: "UInt32", offset: "UInt32" },
    params: { project: "demo", size: 1, offset: 1 },
  },
  "above-id": { inputs: { x: "UInt64" }, params: { x: 1n } },
  like: { inputs: { x: "String" }, params: { x: "a%" } },
  big: { inputs: { id: "UInt64" }, params: { id: 9007199254740993n } },
  array: { inputs: { ids: "Array(UInt64)" }, params: { ids: [1n] } },
  bound: { inputs: { n: "UInt32" }, params: { n: 1 } },
  identifier: { inputs: { col: "Identifier" }, params: { col: "id" } },
  decimal: { inputs: { x: "Decimal(18,2)" }, params: { x: "1.20" } },
  nullable: { inputs: { x: "Nullable(String)" }, params: { x: null } },
  timestamp: {
    inputs: { x: "DateTime64(9,'UTC')" },
    params: { x: "2024-01-01T00:00:00.123456789Z" },
    native: { x: "2024-01-01 00:00:00.123456789" },
  },
  escape: { inputs: { x: "String" }, params: { x: "a'\n\\🪿" } },
  nested: {
    inputs: { x: "Array(Decimal(9,2))" },
    params: { x: ["1.20"] },
    native: { x: [1.2] },
  },
  repeat: { inputs: { x: "UInt64" }, params: { x: 1n } },
  "session-person": { inputs: { team: "UInt64" }, params: { team: 1n } },
  funnel: { inputs: { workspaceId: "UInt64" }, params: { workspaceId: 1n } },
  retention: { inputs: { workspaceId: "UInt64" }, params: { workspaceId: 1n } },
  sessions: { inputs: { workspaceId: "UInt64" }, params: { workspaceId: 1n } },
  "daily-usage": {
    inputs: { accountId: "UInt64", start: "Date", end: "Date" },
    params: { accountId: 1n, start: "2024-01-01", end: "2024-01-03" },
  },
  invoice: {
    inputs: { accountId: "UInt64", start: "Date", end: "Date" },
    params: { accountId: 1n, start: "2024-01-01", end: "2024-01-03" },
  },
  "top-consumers": {
    inputs: { accountId: "UInt64", limit: "UInt32" },
    params: { accountId: 1n, limit: 2 },
  },
  "error-rate": {
    inputs: { environment: "String" },
    params: { environment: "prod" },
  },
  "latency-percentiles": {
    inputs: { environment: "String" },
    params: { environment: "prod" },
  },
  "slow-traces": {
    inputs: { environment: "String", thresholdMs: "UInt32" },
    params: { environment: "prod", thresholdMs: 50 },
  },
};
