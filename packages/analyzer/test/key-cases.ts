// Shared by the embedded tests and the server compatibility runs.
export const ddl = [
  "CREATE TABLE logs (workspace_id UInt64, name String, created_at DateTime, message String, amount Float64, day Date, INDEX words message TYPE tokenbf_v1(1024, 2, 0) GRANULARITY 1) ENGINE = MergeTree PARTITION BY toYYYYMM(day) ORDER BY (workspace_id, name, created_at)",
  "CREATE TABLE names (name String, id UInt64) ENGINE = MergeTree ORDER BY name",
  "CREATE TABLE totals (id UInt64, amount UInt64) ENGINE = SummingMergeTree ORDER BY id",
  "CREATE TABLE signed (id UInt64, sign Int8, note String) ENGINE = CollapsingMergeTree(sign) ORDER BY id",
  "CREATE TABLE expiring (id UInt64, at DateTime, note String) ENGINE = MergeTree ORDER BY id TTL at + INTERVAL 1 DAY",
  "CREATE TABLE prefixed (id UInt64, name String) ENGINE = MergeTree PRIMARY KEY id ORDER BY (id, name)",
  "CREATE TABLE projected (id UInt64, x UInt64, PROJECTION by_x (SELECT * ORDER BY x)) ENGINE = MergeTree ORDER BY id",
  "CREATE TABLE searched (id UInt64, body String, title String, INDEX grams body TYPE ngrambf_v1(4, 1024, 2, 0) GRANULARITY 1, INDEX words title TYPE tokenbf_v1(1024, 2, 0) GRANULARITY 1) ENGINE = MergeTree ORDER BY id",
  "CREATE TABLE matched (id UInt64, name String, tags Array(String)) ENGINE = MergeTree ORDER BY position(name, 'hello')",
  "CREATE TABLE tagged (id UInt64, tags Array(String), INDEX vip has(tags, 'vip') TYPE set(2) GRANULARITY 1) ENGINE = MergeTree ORDER BY id",
  "CREATE TABLE named (id UInt64, name String, INDEX vip equals(name, 'hello') TYPE set(2) GRANULARITY 1) ENGINE = MergeTree ORDER BY id",
  "CREATE TABLE nested (person Tuple(id UInt64), other String) ENGINE = MergeTree ORDER BY person.id",
  "CREATE TABLE orders (person Nested(id UInt64, title String), other String) ENGINE = MergeTree ORDER BY person.id[1]",
  "CREATE TABLE tickets (id UInt64, state Enum8('' = 0, 'it\\'s' = 1, 'open' = 2), title String, INDEX words title TYPE tokenbf_v1(1024, 2, 0) GRANULARITY 1) ENGINE = MergeTree ORDER BY id",
  "CREATE TABLE unsorted (id UInt64) ENGINE = MergeTree ORDER BY tuple()",
  "CREATE TABLE checked (id UInt64, amount UInt64, CONSTRAINT positive CHECK amount > 0) ENGINE = MergeTree ORDER BY id",
];

type Case = [where: string, params?: Record<string, string>];
const name = { name: "x" };
const from = { from: "2020-01-02 03:04:05" };
export const plans: Record<"used" | "unused", Case[]> = {
  used: [
    ["logs WHERE workspace_id = 1"],
    ["logs WHERE name = 'x'"],
    ["logs WHERE day = '2020-01-02'"],
    ["logs WHERE hasToken(message, 'x')"],
    ["logs WHERE toString(workspace_id) = '5'"],
    ["logs WHERE toDate(created_at) = '2020-01-02'"],
    ["logs WHERE amount = 1 ORDER BY workspace_id LIMIT 5"],
    // Recommended optional filters.
    [
      "names WHERE ({name:Nullable(String)} IS NULL OR name = {name:Nullable(String)})",
      name,
    ],
    [
      "logs WHERE ({from:Nullable(DateTime)} IS NULL OR created_at >= {from:Nullable(DateTime)})",
      from,
    ],
    [
      "logs WHERE (CAST({from:Nullable(DateTime('UTC'))} AS Nullable(DateTime)) IS NULL OR created_at >= CAST({from:Nullable(DateTime('UTC'))} AS Nullable(DateTime)))",
      from,
    ],
    [
      "names WHERE (empty({names:Array(String)}) OR name IN {names:Array(String)})",
      { names: "['x']" },
    ],
  ],
  unused: [
    ["logs WHERE amount = 1"],
    ["logs WHERE lower(name) = 'x'"],
    ["logs WHERE workspace_id % 10 = 1"],
    ["logs WHERE workspace_id = 1 OR amount = 1"],
    ["names WHERE name LIKE '%x'"],
    ["names WHERE name = coalesce({name:Nullable(String)}, name)", name],
    ["names WHERE ifNull(name = {name:Nullable(String)}, 1)", name],
    ["totals WHERE amount = 1"],
    ["signed WHERE note = 'x'"],
    ["expiring WHERE note = 'x'"],
    ["prefixed WHERE name = 'x'"],
  ],
};
