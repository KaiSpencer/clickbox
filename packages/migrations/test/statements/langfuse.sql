-- Source: https://github.com/langfuse/langfuse
-- Commit: a0d8479b35101abe8214061345a8a6b88df5d711
-- Licence: MIT, see LICENSES.md

-- packages/shared/clickhouse/migrations/canonical/0059_finalize_topic_tables.down.sql
CREATE TABLE IF NOT EXISTS topic_facet_summaries
(
    project_id String,
    facet_id String,
    facet_version UInt32,
    trace_id String DEFAULT '',
    session_id String DEFAULT '',
    CONSTRAINT topic_source_present CHECK notEmpty(trace_id) OR notEmpty(session_id),
    environment LowCardinality(String),
    trace_name String DEFAULT '',
    CONSTRAINT topic_trace_name CHECK notEmpty(trace_id) OR empty(trace_name),
    unit_start_time DateTime64(3, 'UTC'),
    trigger_type LowCardinality(String) DEFAULT 'manual_poc',
    processing_state Enum8('complete' = 2, 'not_applicable' = 3, 'insufficient_input' = 4),
    summary String CODEC(ZSTD(3)),
    embedding Array(BFloat16),
    transcript_id String DEFAULT 'poc',
    transcript_version LowCardinality(String) DEFAULT 'poc',
    summary_model LowCardinality(String),
    embedding_model LowCardinality(String),
    provided_usage_details Map(LowCardinality(String), UInt64),
    usage_details Map(LowCardinality(String), UInt64),
    provided_cost_details Map(LowCardinality(String), Decimal(18,12)),
    cost_details Map(LowCardinality(String), Decimal(18,12)),
    calculated_input_cost Decimal(18,12) MATERIALIZED arraySum(mapValues(mapFilter(x -> positionCaseInsensitive(x.1, 'input') > 0, cost_details))),
    calculated_output_cost Decimal(18,12) MATERIALIZED arraySum(mapValues(mapFilter(x -> positionCaseInsensitive(x.1, 'output') > 0, cost_details))),
    calculated_total_cost Decimal(18,12) MATERIALIZED arraySum(mapValues(mapFilter(x -> positionCaseInsensitive(x.1, 'input') > 0 OR positionCaseInsensitive(x.1, 'output') > 0, cost_details))),
    total_cost Decimal(18,12) ALIAS cost_details['total'],
    processed_at DateTime64(3, 'UTC'),
    metadata String CODEC(ZSTD(3)),
    PROJECTION latest_source_versions
    (
        SELECT project_id, facet_id, facet_version, trace_id, session_id, unit_start_time, processed_at
        ORDER BY (project_id, facet_id, trace_id, if(trace_id = '', session_id, ''), facet_version)
    )
)
ENGINE = ReplacingMergeTree(processed_at)
PARTITION BY toYYYYMM(unit_start_time)
PRIMARY KEY (project_id, toStartOfMinute(unit_start_time), facet_id, facet_version)
ORDER BY (project_id, toStartOfMinute(unit_start_time), facet_id, facet_version, trace_id, if(trace_id = '', session_id, ''))
SETTINGS deduplicate_merge_projection_mode = 'rebuild', lightweight_mutation_projection_mode = 'rebuild';

-- packages/shared/clickhouse/migrations/canonical/0051_add_topics.up.sql
CREATE TABLE IF NOT EXISTS topics
(
    project_id String,
    id String,
    stable_id String,
    created_by_run_id String,
    created_at DateTime64(3, 'UTC'),
    name String,
    description String CODEC(ZSTD(3)),
    centroid Array(Float64),
    radius Float64,
    tags Array(String) DEFAULT [],
    representative_summaries Array(Tuple(facet_id String, facet_version UInt32, trace_id String, session_id String)),
    metadata String CODEC(ZSTD(3))
)
ENGINE = ReplacingMergeTree(created_at)
PARTITION BY toYYYYMM(created_at)
ORDER BY (project_id, toDate(created_at), id)
SETTINGS enable_block_number_column = 1, enable_block_offset_column = 1;

-- packages/shared/clickhouse/migrations/canonical/0057_create_billable_events.up.sql
CREATE TABLE IF NOT EXISTS billable_events
(
    ingested_at DateTime('UTC') DEFAULT now(),
    project_id String,
    event_type LowCardinality(String),
    event_id String,
    event_time DateTime64(3),
    event_bytes UInt64,
    environment LowCardinality(String) DEFAULT ''
)
ENGINE = MergeTree
PARTITION BY toMonday(ingested_at)
PRIMARY KEY (project_id, toStartOfFifteenMinutes(ingested_at))
ORDER BY (project_id, toStartOfFifteenMinutes(ingested_at), event_type, event_id);

-- packages/shared/clickhouse/migrations/canonical/0038_create_observations_batch_staging.up.sql
CREATE TABLE IF NOT EXISTS observations_batch_staging
(
    id String,
    trace_id String,
    project_id String,
    type LowCardinality(String),
    parent_observation_id Nullable(String),
    start_time DateTime64(3),
    end_time Nullable(DateTime64(3)),
    name String,
    metadata Map(LowCardinality(String), String),
    level LowCardinality(String),
    status_message Nullable(String),
    version Nullable(String),
    input Nullable(String) CODEC(ZSTD(3)),
    output Nullable(String) CODEC(ZSTD(3)),
    provided_model_name Nullable(String),
    internal_model_id Nullable(String),
    model_parameters Nullable(String),
    provided_usage_details Map(LowCardinality(String), UInt64),
    usage_details Map(LowCardinality(String), UInt64),
    provided_cost_details Map(LowCardinality(String), Decimal64(12)),
    cost_details Map(LowCardinality(String), Decimal64(12)),
    total_cost Nullable(Decimal64(12)),
    usage_pricing_tier_id Nullable(String),
    usage_pricing_tier_name Nullable(String),
    tool_definitions Map(String, String),
    tool_calls Array(String),
    tool_call_names Array(String),
    completion_start_time Nullable(DateTime64(3)),
    prompt_id Nullable(String),
    prompt_name Nullable(String),
    prompt_version Nullable(UInt16),
    created_at DateTime64(3) DEFAULT now(),
    updated_at DateTime64(3) DEFAULT now(),
    event_ts DateTime64(3),
    is_deleted UInt8,
    s3_first_seen_timestamp DateTime64(3),
    environment LowCardinality(String) DEFAULT 'default'
)
ENGINE = ReplacingMergeTree(event_ts, is_deleted)
PARTITION BY toStartOfInterval(s3_first_seen_timestamp, INTERVAL 3 MINUTE)
PRIMARY KEY (project_id, toDate(s3_first_seen_timestamp))
ORDER BY (
    project_id,
    toDate(s3_first_seen_timestamp),
    trace_id,
    id
)
TTL toDateTime(s3_first_seen_timestamp) + INTERVAL 48 HOUR
SETTINGS ttl_only_drop_parts = 1;
