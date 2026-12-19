CREATE TABLE hits (UserID UInt64, RegionID UInt32, AdvEngineID Int32, ResolutionWidth UInt16, SearchPhrase String, EventDate Date, MobilePhoneModel String, MobilePhone UInt8, SearchEngineID UInt16, EventTime DateTime, URL String, Title String, CounterID UInt32, Referer String, ClientIP UInt32, IsRefresh UInt8, WatchID UInt64, DontCountHits UInt8, IsLink UInt8, IsDownload UInt8, TraficSourceID Int8, URLHash UInt64, RefererHash UInt64, WindowClientWidth UInt16, WindowClientHeight UInt16) ENGINE=MergeTree ORDER BY UserID SETTINGS index_granularity=8192;

CREATE TABLE traces (Timestamp DateTime64(9) CODEC(Delta(8), ZSTD(3)), TraceId String CODEC(ZSTD(3)), SpanName LowCardinality(String), ServiceName LowCardinality(String), ResourceAttributes Map(LowCardinality(String), String), Duration UInt64) ENGINE=MergeTree ORDER BY (ServiceName,Timestamp);

CREATE TABLE events (id UInt64, name String, ts DateTime64(9,'UTC'), amount Decimal(18,2), tags Array(String), props Map(String,Nullable(UInt64)), pair Tuple(a UInt64,b Nullable(String)), opt Nullable(String), day Date MATERIALIZED toDate(ts), label String ALIAS upper(name)) ENGINE=ReplacingMergeTree ORDER BY id;

CREATE TABLE misc (ip IPv4, ip6 IPv6, token FixedString(4), huge UInt128, state Enum8('ok'=1), obj JSON, dyn Dynamic, v Variant(UInt64,String), nums LowCardinality(Nullable(String)), nest Nested(k String,n UInt64), pt Point) ENGINE=Memory;

CREATE TABLE sink (id UInt64,name String DEFAULT 'anon') ENGINE=Memory;

CREATE VIEW recent AS SELECT id,name FROM events WHERE id > 0;

CREATE TABLE otel_logs (Timestamp DateTime64(9), SeverityText LowCardinality(String), Body String, ServiceName LowCardinality(String), LogAttributes Map(String,String)) ENGINE=MergeTree ORDER BY Timestamp;

CREATE TABLE arrays_test (s String, arr Array(UInt8)) ENGINE=Memory;

CREATE TABLE stock (volume UInt64,price Float64,open Float64) ENGINE=Memory;

CREATE TABLE sessions_raw (team_id UInt64, session_id String, distinct_id String, started DateTime, ended DateTime, urls Array(String)) ENGINE=Memory;

CREATE TABLE people (team_id UInt64, distinct_id String, version UInt64, is_deleted UInt8, properties String) ENGINE=Memory;

CREATE TABLE observations (project_id String, trace_id String, id String, version UInt64, model String, cost Decimal(18,6), usage Map(String, UInt64), start_time DateTime64(3), end_time Nullable(DateTime64(3))) ENGINE=ReplacingMergeTree(version) ORDER BY (project_id,id)
