// Independent checks for cases where a missing seed or a lossy conversion
// would let both sides agree on an uninteresting or incorrect result.
export const examples: Record<string, Record<string, unknown>[]> = {
  "session-person": [
    { session_id: "a", email: "one@example.test" },
    { session_id: "b", email: null },
  ],
  "session-path": [
    { session_id: "a", path: "/", step: 1 },
    { session_id: "a", path: "/checkout", step: 2 },
  ],
  "observation-page": [{ id: "a", trace_id: "t1", model: "small" }],
  "trace-cost": [{ trace_id: "t1", total_cost: "0.124456", tokens: 42n }],
  "observation-latency": [
    { id: "a", latency_ms: 1234n },
    { id: "b", latency_ms: null },
  ],
  "dashboard-time-series": [
    { time: "2024-01-01T12:00:00Z", series: "web", total: 42n },
  ],
  "literal-text": [
    { number: 1n, text: "2024-01-01T00:00:00Z" },
    { number: 0n, text: "1.2000" },
  ],
  "fixed-padding": [{ padded: new Uint8Array([97, 98, 0, 0]) }],
  "empty-contract": [],
  "unsigned-boundary": [{ maximum: 2n ** 256n - 1n }],
  complex: [
    {
      id: 1n,
      ts: "2024-01-01T00:00:00.123456789Z",
      amount: "1.20",
      tags: ["x", "y"],
      props: [
        ["x", 1n],
        ["x", null],
      ],
      pair: { a: 1n, b: null },
      opt: null,
    },
    {
      id: 9007199254740993n,
      ts: "2024-01-02T00:00:00.000000001Z",
      amount: "-2.35",
      tags: [],
      props: [],
      pair: { a: 2n, b: "ok" },
      opt: "z",
    },
  ],
};

// JSON loses the type tag of opaque integers and cannot encode arbitrary
// FixedString bytes. Pin both representations independently in these cases.
type Rows = Record<string, unknown>[];
export const wireExamples: Record<string, { binary: Rows; json: Rows }> = {
  "populated-opaque": {
    json: [
      {
        number: "0",
        obj: { meta: { role: "admin" }, user: "amy" },
        dyn: "42",
        v: "42",
      },
      { number: "1", obj: { user: "bob" }, dyn: "hello", v: "hello" },
    ],
    binary: [
      {
        number: 0n,
        obj: new Map([
          ["meta.role", "admin"],
          ["user", "amy"],
        ]),
        dyn: 42n,
        v: 42n,
      },
      { number: 1n, obj: new Map([["user", "bob"]]), dyn: "hello", v: "hello" },
    ],
  },
  "binary-fixed": {
    json: [{ bytes: "\ufffd\0" }],
    binary: [{ bytes: new Uint8Array([255, 0]) }],
  },
};

// The timestamp decoder preserves the exact fractional scale from the header.
export function exampleFor(name: string, columns: Record<string, string>) {
  if (name === "dashboard-time-series" && columns.time === "DateTime64(9)")
    return [
      { time: "2024-01-01T12:00:00.000000000Z", series: "web", total: 42n },
    ];
  return examples[name];
}
