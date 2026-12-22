import { expanded } from "./types.ts";
export type Values = Record<string, import("clickbox/sql").Value>;
interface Fixture {
  file: string;
  params: Record<string, string>;
  projectJson?: (sql: string) => string;
  binaryColumns?: [string, string][];
  columns: [string, string][];
  examples: {
    input: Values;
    rows: Values[];
    embedded?: Record<string, string | null>;
    json?: unknown[];
  }[];
  invalid?: Values[];
}

const zero = { id: 0n, bucket: 0, value: "" };
const below = { id: 9007199254740991n, bucket: 1, value: "π" };
const exact = { id: 9007199254740992n, bucket: 1, value: "quote's" };
const above = { id: 9007199254740993n, bucket: 1, value: "a\\test" };
const max = {
  id: 18446744073709551615n,
  bucket: 4294967295,
  value: "line\nbreak",
};
const boundaries = [zero, below, exact, above, max];
const columns: Fixture["columns"] = [
  ["id", "UInt64"],
  ["bucket", "UInt32"],
  ["value", "String"],
];

export const cases: Fixture[] = [
  expanded,
  {
    file: "unaliased.sql",
    params: {},
    columns: [["count()", "UInt64"]],
    examples: [{ input: {}, rows: [{ "count()": 6n }] }],
  },
  {
    file: "get-stats.sql",
    params: { workspaceId: "UInt64" },
    columns: [
      ["name", "String"],
      ["total", "UInt64"],
    ],
    examples: [
      {
        input: { workspaceId: 7n },
        rows: [
          { name: "failed", total: 1n },
          { name: "queued", total: 1n },
          { name: "sent", total: 2n },
        ],
      },
      {
        input: { workspaceId: above.id },
        rows: [{ name: "delivered", total: 1n }],
      },
      { input: { workspaceId: 0n }, rows: [] },
    ],
    invalid: [{ workspaceId: 42 }, { workspaceId: -1n }, {}],
  },
  {
    file: "ranked-events.sql",
    params: { workspaceId: "UInt64" },
    columns: [
      ["label", "String"],
      ["total", "UInt64"],
    ],
    examples: [
      {
        input: { workspaceId: 7n },
        rows: [
          { label: "sent", total: 2n },
          { label: "failed", total: 1n },
          { label: "queued", total: 1n },
        ],
      },
    ],
  },
  {
    file: "count-events.sql",
    params: { workspaceId: "UInt64" },
    columns: [["total", "UInt64"]],
    examples: [
      { input: { workspaceId: 7n }, rows: [{ total: 4n }] },
      { input: { workspaceId: 0n }, rows: [{ total: 0n }] },
    ],
  },
  {
    file: "event_summary.sql",
    params: { workspaceId: "UInt64" },
    columns: [
      ["label", "String"],
      ["total", "UInt64"],
      ["mean", "Float64"],
      ["signed_id", "Int64"],
    ],
    examples: [
      {
        input: { workspaceId: above.id },
        rows: [{ label: "DELIVERED", total: 1n, mean: 1, signed_id: above.id }],
      },
      { input: { workspaceId: 42n }, rows: [] },
    ],
  },
  {
    file: "get_events.sql",
    params: { workspaceId: "UInt64" },
    columns: [
      ["id", "UInt64"],
      ["name", "String"],
    ],
    examples: [
      {
        input: { workspaceId: 9007199254740993n },
        rows: [{ id: 9007199254740993n, name: "delivered" }],
      },
      { input: { workspaceId: 42n }, rows: [{ id: 2n, name: "failed" }] },
      { input: { workspaceId: 0n }, rows: [] },
    ],
  },
  {
    file: "get_events_alias.sql",
    params: { workspaceId: "UInt64" },
    columns: [
      ["id", "UInt64"],
      ["label", "String"],
    ],
    examples: [
      { input: { workspaceId: 42n }, rows: [{ id: 2n, label: "failed" }] },
    ],
  },
  {
    file: "repeated.sql",
    params: { key: "UInt64" },
    columns: [["id", "UInt64"]],
    examples: [
      { input: { key: 9007199254740993n }, rows: [{ id: 9007199254740993n }] },
      { input: { key: 42n }, rows: [] },
    ],
  },
  {
    file: "by_id.sql",
    params: { id: "UInt64" },
    columns,
    examples: boundaries.map((row) => ({ input: { id: row.id }, rows: [row] })),
    invalid: [{ id: -1n }, { id: 18446744073709551616n }, { id: 1 }, {}],
  },
  {
    file: "by_bucket.sql",
    params: { bucket: "UInt32" },
    columns,
    examples: [
      { input: { bucket: 0 }, rows: [zero] },
      { input: { bucket: 1 }, rows: [below, exact, above] },
      { input: { bucket: 4294967295 }, rows: [max] },
    ],
    invalid: [
      { bucket: -1 },
      { bucket: 4294967296 },
      { bucket: 1.5 },
      { bucket: 1n },
    ],
  },
  {
    file: "by_value.sql",
    params: { value: "String" },
    columns,
    examples: boundaries.map((row) => ({
      input: { value: row.value },
      rows: [row],
    })),
    invalid: [{ value: 0 }],
  },
  {
    file: "by_status.sql",
    params: {
      status: "Enum('sent', 'failed', 'delivered')",
      workspaceId: "UInt64",
      previous: "Nullable(Enum8('failed' = 1, 'sent' = 2))",
      statuses: "Array(Enum('failed', 'sent'))",
    },
    columns: [
      ["id", "UInt64"],
      ["name", "String"],
      ["wanted", "String"],
    ],
    examples: [
      {
        input: {
          status: "sent",
          workspaceId: 7n,
          previous: null,
          statuses: ["sent", "failed"],
        },
        embedded: {
          status: "sent",
          workspaceId: "7",
          previous: null,
          statuses: "['sent','failed']",
        },
        rows: [
          { id: 3n, name: "sent", wanted: "sent" },
          { id: 6n, name: "sent", wanted: "sent" },
        ],
      },
      {
        input: {
          status: "failed",
          workspaceId: 7n,
          previous: "sent",
          statuses: ["failed"],
        },
        embedded: {
          status: "failed",
          workspaceId: "7",
          previous: "sent",
          statuses: "['failed']",
        },
        rows: [{ id: 5n, name: "failed", wanted: "failed" }],
      },
      {
        input: {
          status: "sent",
          workspaceId: 7n,
          previous: "sent",
          statuses: ["sent"],
        },
        embedded: {
          status: "sent",
          workspaceId: "7",
          previous: "sent",
          statuses: "['sent']",
        },
        rows: [],
      },
      {
        input: {
          status: "sent",
          workspaceId: 7n,
          previous: null,
          statuses: [],
        },
        embedded: {
          status: "sent",
          workspaceId: "7",
          previous: null,
          statuses: "[]",
        },
        rows: [],
      },
    ],
    invalid: [
      { status: "queued", workspaceId: 7n, previous: null, statuses: [] },
      { status: "sent", workspaceId: 7n, previous: "queued", statuses: [] },
      { status: "sent", workspaceId: 7n, previous: null, statuses: [null] },
    ],
  },
];
