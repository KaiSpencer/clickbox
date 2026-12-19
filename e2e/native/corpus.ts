import { readFileSync, globSync } from "node:fs";
import { resolve } from "node:path";
import type { Value } from "clickbox/sql";
const read = (p: string) =>
  readFileSync(resolve(import.meta.dirname, p), "utf8").trim();
export const ddl = [
  "CREATE TABLE hits (UserID UInt64, RegionID UInt32, AdvEngineID Int32, ResolutionWidth UInt16, SearchPhrase String, EventDate Date, MobilePhoneModel String) ENGINE=MergeTree ORDER BY UserID SETTINGS index_granularity=8192",
  "CREATE TABLE traces (Timestamp DateTime64(9) CODEC(Delta(8), ZSTD(3)), TraceId String CODEC(ZSTD(3)), SpanName LowCardinality(String), ServiceName LowCardinality(String), ResourceAttributes Map(LowCardinality(String), String), Duration UInt64) ENGINE=MergeTree ORDER BY (ServiceName,Timestamp)",
  "CREATE TABLE events (id UInt64, name String, ts DateTime64(9,'UTC'), amount Decimal(18,2), tags Array(String), props Map(String,Nullable(UInt64)), pair Tuple(a UInt64,b Nullable(String)), opt Nullable(String), day Date MATERIALIZED toDate(ts), label String ALIAS upper(name)) ENGINE=ReplacingMergeTree ORDER BY id",
  "CREATE TABLE misc (ip IPv4, ip6 IPv6, token FixedString(4), huge UInt128, state Enum8('ok'=1), obj JSON, dyn Dynamic, v Variant(UInt64,String), nums LowCardinality(Nullable(String)), nest Nested(k String,n UInt64), pt Point) ENGINE=Memory",
  "CREATE TABLE sink (id UInt64,name String DEFAULT 'anon') ENGINE=Memory",
  "CREATE VIEW recent AS SELECT id,name FROM events WHERE id > 0",
  ...Array.from(
    globSync("../migrations/*_{analytics,billing,observability}/*.sql", {
      cwd: import.meta.dirname,
    }),
  )
    .sort()
    .map(read),
];
export const seeds = [
  "hits VALUES (1,2,3,400,'foo','2024-01-01','X'),(2,2,0,200,'bar','2024-01-02','Y')",
  "traces VALUES ('2024-01-01 12:00:00.123456789','abc','GET','web',{'host':'api'},42)",
  "events (id,name,ts,amount,tags,props,pair,opt) VALUES (1,'abc','2024-01-01 00:00:00.123456789',1.20,['x','y'],map('x',1,'x',NULL),(1,NULL),NULL),(9007199254740993,'def','2024-01-02 00:00:00.000000001',-2.35,[],map(),(2,'ok'),'z')",
  "misc (ip,ip6,token,huge,state,nums,pt) VALUES ('127.0.0.1','::1','abcd',123,'ok','one',(1,2))",
  "activity VALUES (1,1,'2024-01-01','view'),(1,1,'2024-01-08','cart')",
  "usage_events VALUES (1,'foo','2024-01-01',2,1.2000,true)",
  "spans VALUES ('a','web',100,{'environment':'prod','status':'error'})",
];
type Args = Record<string, Value>;
export const cases: Record<
  string,
  { g: string; sql: string; p: Args; raw: Args }
> = {};
function group(
  g: string,
  items: Record<string, string | [string, Args, Args?]>,
) {
  for (const [k, x] of Object.entries(items)) {
    const [sql, p = {}, raw = p] = typeof x === "string" ? [x] : x;
    cases[k] = { g, sql, p, raw };
  }
}
group("ordinary", {
  ping: "SELECT 1 AS x",
  star: "SELECT * FROM events",
  qualified: "SELECT id FROM default.events",
  view: "SELECT id,name FROM recent ORDER BY id",
  alias: "SELECT day,label FROM events ORDER BY id",
  basic: "SELECT id,name FROM events ORDER BY id",
  literal: "SELECT id FROM events WHERE id = 1",
  lim: "SELECT id FROM events ORDER BY id LIMIT 1",
  distinct: "SELECT DISTINCT name FROM events",
  gt: ["SELECT id FROM events WHERE id > {x:UInt64}", { x: 1n }],
  like: ["SELECT id FROM events WHERE name LIKE {x:String}", { x: "a%" }],
  nulls: "SELECT id FROM events WHERE opt IS NULL",
  pre: "SELECT id FROM events PREWHERE id = 1",
  final: "SELECT id FROM events FINAL",
  union: "SELECT id FROM events UNION ALL SELECT id FROM events",
  leftjoin:
    "SELECT e.id,s.name FROM events e LEFT JOIN sink s ON e.id=s.id ORDER BY e.id",
  count: "SELECT count() AS n FROM events",
  noalias: "SELECT count(*) FROM events",

  quoted: "SELECT id AS `user.id` FROM events ORDER BY id",
  system: "SELECT name FROM system.tables ORDER BY name LIMIT 1",
});
group(
  "ClickBench",
  Object.fromEntries(
    read("bench.sql")
      .split("\n")
      .map((x, i) => ["q" + (i + 1), x]),
  ),
);
group("telemetry", {
  grafana:
    "SELECT TraceId as traceID, ServiceName as serviceName, SpanName as operationName, Timestamp as startTime FROM traces",
  attributes: "SELECT ResourceAttributes FROM traces",
  attr: "SELECT ResourceAttributes['host'] AS host FROM traces",
  duration: "SELECT Duration / 1000000 AS ms FROM traces",
  bucket:
    "SELECT toStartOfMinute(Timestamp) AS t, count() AS n FROM traces GROUP BY t",
});
group("analytics", {
  qualify:
    "SELECT number, count() OVER (PARTITION BY number % 3) AS partition_count FROM numbers(10) QUALIFY partition_count = 4",
  explode: "SELECT id, tag FROM events ARRAY JOIN tags AS tag",
  sumif: "SELECT sumIf(amount,name = 'abc') AS revenue FROM events",
  latest: "SELECT argMax(name,ts) AS latest FROM events",
  rank: "SELECT row_number() OVER (ORDER BY id) AS r FROM events",
  running:
    "SELECT sum(amount) OVER (ORDER BY id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS running FROM events",
  uniq: "SELECT uniqExact(name) AS n FROM events",
  quantile: "SELECT quantileTDigest(0.95)(id) AS p FROM events",
  cte: "WITH e AS (SELECT id FROM events) SELECT id FROM e ORDER BY id",
  scalar: "WITH 1 AS a SELECT id+a AS x FROM events",
  ratio: "SELECT id / 0 AS ratio FROM events",
  fill: "SELECT day,count() AS n FROM events GROUP BY day ORDER BY day WITH FILL",
  groupall: "SELECT name,count() AS n FROM events GROUP BY ALL",
  limitby: "SELECT id FROM events ORDER BY id LIMIT 1 BY name",
});
group(
  "types",
  Object.fromEntries(
    [
      "ip",
      "ip6",
      "token",
      "huge",
      "state",
      "obj",
      "dyn",
      "v",
      "nums",
      "nest.k",
      "pt",
    ].map((x) => [x.replace(".", ""), "SELECT " + x + " FROM misc"]),
  ),
);
group("types", {
  complex: "SELECT id,ts,amount,tags,props,pair,opt FROM events ORDER BY id",
  field: "SELECT pair.a FROM events ORDER BY id",
  jsonpath: "SELECT obj.user FROM misc",
  negative: "SELECT amount FROM events ORDER BY id",
  strip: "SELECT toString(ip) AS ip_text FROM misc",
  mapkeys: "SELECT mapKeys(props) AS keys FROM events",
});
group("params", {
  big: [
    "SELECT name FROM events WHERE id = {id:UInt64}",
    { id: 9007199254740993n },
  ],
  array: [
    "SELECT id FROM events WHERE id IN {ids:Array(UInt64)}",
    { ids: [1n] },
  ],
  bound: ["SELECT id FROM events ORDER BY id LIMIT {n:UInt32}", { n: 1 }],
  identifier: ["SELECT {col:Identifier} FROM events", { col: "id" }],
  decimal: [
    "SELECT id FROM events WHERE amount = {x:Decimal(18,2)}",
    { x: "1.20" },
  ],
  nullable: ["SELECT {x:Nullable(String)} AS x FROM events", { x: null }],
  timestamp: [
    "SELECT id FROM events WHERE ts = {x:DateTime64(9,'UTC')}",
    { x: "2024-01-01T00:00:00.123456789Z" },
    { x: "2024-01-01 00:00:00.123456789" },
  ],
  escape: ["SELECT {x:String} AS x FROM events", { x: "a'\n\\🪿" }],
  nested: [
    "SELECT {x:Array(Decimal(9,2))} AS x FROM events",
    { x: ["1.20"] },
    { x: [1.2] },
  ],
  repeat: [
    "SELECT id FROM events WHERE id >= {x:UInt64} AND id < {x:UInt64}",
    { x: 1n },
  ],
});
const args = {
  workspaceId: 1n,
  accountId: 1n,
  start: "2024-01-01",
  end: "2024-01-03",
  limit: 2,
  environment: "prod",
  thresholdMs: 50,
};
for (const path of globSync(
  "../queries/{analytics,billing,observability}/*.sql",
  { cwd: import.meta.dirname },
)) {
  const sql = read(path);
  group("PR22", {
    [path.split("/").pop()!.split(".")[0]!]: [
      sql,
      Object.fromEntries(
        Object.entries(args).filter(([k]) => sql.includes("{" + k + ":")),
      ),
    ],
  });
}
ddl.push(
  "CREATE TABLE otel_logs (Timestamp DateTime64(9), SeverityText LowCardinality(String), Body String, ServiceName LowCardinality(String), LogAttributes Map(String,String)) ENGINE=MergeTree ORDER BY Timestamp",
);
seeds.push(
  "otel_logs SELECT now(), 'info','http','clickhouse-exporter',map('container_name','/example_flog_1')",
);
group(
  "OTel",
  Object.fromEntries(
    read("otel.sql")
      .split(/\n\n+/)
      .map((sql, i) => ["logs" + i, sql]),
  ),
);
group("analytics", {
  docArray: "SELECT s, arr, a FROM arrays_test ARRAY JOIN arr AS a",
  docCombinator: "SELECT sumIf(volume, price > open) AS up FROM stock",
  docWindow:
    "SELECT number, count() OVER (PARTITION BY number % 3) AS partition_count FROM numbers(10) QUALIFY partition_count = 4 ORDER BY number",
});
ddl.push(
  "CREATE TABLE arrays_test (s String, arr Array(UInt8)) ENGINE=Memory",
  "CREATE TABLE stock (volume UInt64,price Float64,open Float64) ENGINE=Memory",
);
seeds.push(
  "arrays_test VALUES ('Hello',[1,2]),('empty',[])",
  "stock VALUES (10,2,1),(20,1,2)",
);
