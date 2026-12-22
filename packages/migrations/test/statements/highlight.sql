-- Source: https://github.com/highlight/highlight
-- Commit: 61b2287752997a54d2a48469f64b649883aa9f35
-- Licence: Apache-2.0, see LICENSES.md

-- backend/clickhouse/migrations/000092_drop_new_traces_by_id_mv.down.sql
CREATE TABLE IF NOT EXISTS traces_by_id_new (
    `Timestamp` DateTime64(9),
    `UUID` UUID,
    `TraceId` String,
    `SpanId` String,
    `ParentSpanId` String,
    `ProjectId` UInt32,
    `SecureSessionId` String,
    `TraceState` String,
    `SpanName` LowCardinality(String),
    `SpanKind` LowCardinality(String),
    `Duration` Int64,
    `ServiceName` LowCardinality(String),
    `ServiceVersion` String,
    `TraceAttributes` Map(LowCardinality(String), String),
    `StatusCode` LowCardinality(String),
    `StatusMessage` String,
    `Environment` String,
    `HasErrors` Bool,
    `Events.Timestamp` Array(DateTime64(9)),
    `Events.Name` Array(LowCardinality(String)),
    `Events.Attributes` Array(Map(LowCardinality(String), String)),
    `Links.TraceId` Array(String),
    `Links.SpanId` Array(String),
    `Links.TraceState` Array(String),
    `Links.Attributes` Array(Map(LowCardinality(String), String))
)
    ENGINE = MergeTree
        PARTITION BY farmHash64(TraceId) % 16
        ORDER BY (ProjectId, TraceId)
        TTL toDateTime(Timestamp) + toIntervalDay(30);

-- backend/clickhouse/migrations/000024_create_logs_sampling_table.up.sql
CREATE TABLE IF NOT EXISTS logs_sampling (
    `Timestamp` DateTime,
    `UUID` UUID,
    `TraceId` String,
    `SpanId` String,
    `TraceFlags` UInt32,
    `SeverityText` LowCardinality(String),
    `SeverityNumber` Int32,
    `ServiceName` LowCardinality(String),
    `Body` String,
    `LogAttributes` Map(LowCardinality(String), String),
    `ProjectId` UInt32,
    `SecureSessionId` String,
    `Source` String,
    `ServiceVersion` String
) ENGINE = MergeTree
ORDER BY (
        ProjectId,
        toStartOfDay(Timestamp),
        cityHash64(UUID)
    ) SAMPLE BY cityHash64(UUID) TTL Timestamp + toIntervalDay(30);

-- backend/clickhouse/migrations/000041_create_traces_table_new.up.sql
CREATE TABLE IF NOT EXISTS traces_new (
    Timestamp DateTime64(9),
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
        Timestamp DateTime64(9),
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
) ENGINE = MergeTree PARTITION BY toDate(Timestamp)
ORDER BY (ProjectId, Timestamp, UUID) TTL toDateTime(Timestamp) + toIntervalDay(30) SETTINGS index_granularity = 8192,
    ttl_only_drop_parts = 1,
    min_age_to_force_merge_seconds = 3600;
