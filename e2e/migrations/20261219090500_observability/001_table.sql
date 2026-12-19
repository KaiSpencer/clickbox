CREATE TABLE spans (
    trace_id String,
    service LowCardinality(String),
    duration_ms UInt32,
    attributes Map(String, String)
) ENGINE = MergeTree ORDER BY (service, trace_id)
