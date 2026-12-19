export const fields = {
  cost: "Tuple(String, Decimal(18, 2))",
  prices: "Array(Nullable(Decimal(38, 9)))",
  instants: "Array(DateTime64(9, 'America/New_York'))",
  active: "Bool",
  uid: "UUID",
  score: "Float32",
  label: "LowCardinality(Nullable(String))",
  day: "Date",
  historic: "Date32",
  created: "DateTime",
  received: "DateTime64(9, 'UTC')",
  amount: "Decimal(38, 9)",
  ids: "Array(Nullable(UInt64))",
  pair: "Tuple(String, UInt64)",
  point: "Tuple(x Int32, y Int32)",
  counts: "Map(String, Nullable(UInt64))",
};
export const row = {
  cost: ["item", "12.34"],
  prices: ["12345678901234567890.123456789", null, "-0.000000001"],
  instants: [
    "1969-12-31T23:59:59.123456789Z",
    "2024-11-03T05:30:00.123456789Z",
    "2024-11-03T06:30:00.123456789Z",
  ],
  active: true,
  uid: "550e8400-e29b-41d4-a716-446655440000",
  score: 1.25,
  label: "hello",
  day: "2024-02-29",
  historic: "1901-01-01",
  created: "2020-01-02T03:04:05Z",
  received: "1969-12-31T23:59:59.123456789Z",
  amount: "12345678901234567890.123456789",
  ids: [null, 18446744073709551615n],
  pair: ["hello", 9007199254740993n],
  point: { x: -1, y: 2 },
  counts: [
    ["repeat", 1n],
    ["repeat", null],
  ],
} as const;
export const expanded = {
  file: "types.sql",
  params: { ...fields, key: "UInt64" },
  // JSON objects collapse repeated keys and JSON numbers lose decimal digits.
  projectJson: (sql: string) =>
    "SELECT * REPLACE (tuple(cost.1,toString(cost.2)) AS cost, arrayMap(x -> toString(x), prices) AS prices, arrayMap(x -> toUnixTimestamp64Nano(x),instants) AS instants, toString(amount) AS amount, arrayZip(mapKeys(counts), mapValues(counts)) AS counts) FROM (" +
    sql +
    ")",
  binaryColumns: Object.entries({ ...fields, created: "DateTime('UTC')" }),
  columns: Object.entries({
    ...fields,
    created: "DateTime('UTC')",
    point: "Tuple(\n    x Int32,\n    y Int32)",
  }),
  examples: [
    {
      input: { ...row, key: 0n },
      rows: [row],
      // Independent ClickHouse text bindings for chDB's queryBind.
      embedded: {
        ...row,
        cost: "('item','12.34')",
        prices: "['12345678901234567890.123456789',NULL,'-0.000000001']",
        instants:
          "['1969-12-31 23:59:59.123456789','2024-11-03 05:30:00.123456789','2024-11-03 06:30:00.123456789']",
        key: "0",
        active: "1",
        score: "1.25",
        created: "2020-01-02 03:04:05",
        received: "1969-12-31 23:59:59.123456789",
        ids: "[NULL,18446744073709551615]",
        pair: "('hello',9007199254740993)",
        point: "(-1,2)",
        counts: "{'repeat':1,'repeat':NULL}",
      },
      json: [
        {
          ...row,
          instants: [
            "-876543211",
            "1730611800123456789",
            "1730615400123456789",
          ],
          created: "2020-01-02 03:04:05",
          received: "1969-12-31 23:59:59.123456789",
          ids: [null, "18446744073709551615"],
          pair: ["hello", "9007199254740993"],
          counts: [
            ["repeat", "1"],
            ["repeat", null],
          ],
        },
      ],
    },
  ],
  invalid: [
    { ...row, key: 0n, amount: 1.2 },
    { ...row, key: 0n, ids: [1] },
    { ...row, key: 0n, point: { x: 0 } },
    { ...row, key: 0n, active: 1 },
  ],
};
