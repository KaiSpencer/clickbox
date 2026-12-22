-- Source: https://github.com/highlight/highlight
-- Commit: 61b2287752997a54d2a48469f64b649883aa9f35
-- Licence: Apache-2.0, see ../LICENSES.md

-- backend/clickhouse/migrations/000137_add_metrics_keys_and_values_tables.up.sql
CREATE TABLE IF NOT EXISTS metrics
(
    `ProjectId`         UInt32,
    `ServiceName`       String,
    `MetricName`        String,
    `MetricType`        Enum8('Empty' = 0, 'Gauge' = 1, 'Sum' = 2, 'Histogram' = 3, 'ExponentialHistogram' = 4, 'Summary' = 5),
    `Attributes`        Map(LowCardinality(String), String),
    `Timestamp`         DateTime CODEC (Delta(4), ZSTD(1)),
    -- meta
    `MetricDescription` SimpleAggregateFunction(anyLast, String),
    `MetricUnit`        SimpleAggregateFunction(anyLast, String),
    `StartTimestamp`    SimpleAggregateFunction(min, DateTime64(9)) CODEC (Delta(8), ZSTD(1)),
    `RetentionDays`     SimpleAggregateFunction(max, UInt8) DEFAULT 30,
    `Exemplars.Attributes` SimpleAggregateFunction(groupArrayArray, Array(Map(String, String))),
    `Exemplars.Timestamp` SimpleAggregateFunction(groupArrayArray, Array(DateTime64(9))),
    `Exemplars.Value` SimpleAggregateFunction(groupArrayArray, Array(Float64)),
    `Exemplars.SpanID` SimpleAggregateFunction(groupArrayArray, Array(String)),
    `Exemplars.TraceID` SimpleAggregateFunction(groupArrayArray, Array(String)),
    `Exemplars.SecureSessionID` SimpleAggregateFunction(groupArrayArray, Array(String)),
    -- histogram
    `Min`               SimpleAggregateFunction(min, Float64),
    `Max`               SimpleAggregateFunction(max, Float64),
    `BucketCounts`      SimpleAggregateFunction(groupArrayArray, Array(UInt64)),
    `ExplicitBounds`    SimpleAggregateFunction(groupArrayArray, Array(Float64)),
    -- summary
    `ValueAtQuantiles.Quantile` SimpleAggregateFunction(groupArrayArray, Array(Float64)),
    `ValueAtQuantiles.Value` SimpleAggregateFunction(groupArrayArray, Array(Float64)),
    -- common
    `Count`             SimpleAggregateFunction(sum, UInt64),
    `Sum`               SimpleAggregateFunction(sum, Float64)
)
    ENGINE = AggregatingMergeTree()
        PARTITION BY toStartOfDay(Timestamp)
        ORDER BY (ProjectId, ServiceName, MetricName, MetricType, Attributes, toUnixTimestamp(Timestamp))
        TTL toDateTime(Timestamp) + toIntervalDay(RetentionDays);
CREATE TABLE IF NOT EXISTS metric_key_values
(
    `ProjectId` Int32,
    `Key`       LowCardinality(String),
    `Day`       DateTime,
    `Value`     String,
    `Count`     UInt64
) ENGINE = SummingMergeTree
      ORDER BY (ProjectId, Key, Day, Value) TTL Day + toIntervalDay(31);
CREATE MATERIALIZED VIEW IF NOT EXISTS metric_attributes_mv
    TO metric_key_values
AS
SELECT ProjectId,
       Attributes.1            AS Key,
       toStartOfDay(Timestamp) AS Day,
       Attributes.2            AS Value,
       count()                 AS Count
FROM metrics
         ARRAY JOIN Attributes
WHERE Key NOT IN (
                  'metric_name',
                  'service_name',
                  'secure_session_id',
                  'trace_id',
                  'span_id'
    )
  AND Value != ''
GROUP BY ALL;

-- backend/clickhouse/migrations/000115_create_event_keys_mv.up.sql
CREATE TABLE IF NOT EXISTS event_key_values (
    `ProjectId` Int32,
    `Key` LowCardinality(String),
    `Day` DateTime,
    `Value` String,
    `Count` UInt64
) ENGINE = SummingMergeTree
ORDER BY (ProjectId, Key, Day, Value);
CREATE TABLE IF NOT EXISTS event_keys (
    `ProjectId` Int32,
    `Key` LowCardinality(String),
    `Day` DateTime,
    `Count` UInt64,
    `Type` String
) ENGINE = SummingMergeTree
ORDER BY (ProjectId, Key, Day);
CREATE MATERIALIZED VIEW IF NOT EXISTS event_keys_mv TO event_keys (
    `ProjectId` Int32,
    `Key` LowCardinality(String),
    `Day` DateTime,
    `Type` LowCardinality(String),
    `Count` UInt64
) AS
SELECT ProjectId,
    Key,
    Day,
    if(
        isNull(toFloat64OrNull(Value)),
        'String',
        'Numeric'
    ) AS Type,
    sum(Count) AS Count
FROM event_key_values
GROUP BY ProjectId,
    Key,
    Day,
    Type;

-- backend/clickhouse/migrations/000081_create_phonehome_mv.up.sql
CREATE TABLE IF NOT EXISTS traces
(
    Timestamp DateTime,
    UUID UUID,
    TraceId String,
    SpanId String,
    ParentSpanId String,
    ProjectId UInt32,
    SecureSessionId String,
    TraceState String,
    SpanName LowCardinality(String),
    SpanKind LowCardinality(String),
    Duration Int64,
    ServiceName LowCardinality(String),
    ServiceVersion String,
    TraceAttributes Map(LowCardinality(String), String),
    StatusCode LowCardinality(String),
    StatusMessage String,
    Events Nested (
        Timestamp DateTime,
        Name LowCardinality(String),
        Attributes Map(LowCardinality(String), String)
    ),
    Links Nested (
        TraceId String,
        SpanId String,
        TraceState String,
        Attributes Map(LowCardinality(String), String)
    ),
    INDEX idx_trace_id TraceId TYPE bloom_filter(0.001) GRANULARITY 1,
    INDEX idx_res_attr_key mapKeys(TraceAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
    INDEX idx_res_attr_value mapValues(TraceAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
    INDEX idx_duration Duration TYPE minmax GRANULARITY 1
)
    ENGINE = MergeTree
        ORDER BY (ProjectId, Timestamp, UUID)
        TTL toDateTime(Timestamp) + toIntervalDay(30)
        SETTINGS index_granularity = 8192, ttl_only_drop_parts = 1;
CREATE TABLE phonehome (
    Timestamp DateTime64(9),
    UUID UUID,
    SpanName LowCardinality(String),
    ServiceName LowCardinality(String),
    ServiceVersion String,
    TraceAttributes Map(LowCardinality(String), String)
)
ENGINE = ReplacingMergeTree
ORDER BY (SpanName, Timestamp, UUID);
CREATE MATERIALIZED VIEW phonehome_mv TO phonehome AS
select Timestamp, UUID, SpanName, ServiceName, ServiceVersion, TraceAttributes
from traces
where ProjectId = 1
  and TraceAttributes['highlight.type'] = 'highlight.phonehome'
  and TraceAttributes['highlight-doppler-config'] like 'docker%';
