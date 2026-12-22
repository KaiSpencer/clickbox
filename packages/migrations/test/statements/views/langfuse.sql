-- Source: https://github.com/langfuse/langfuse
-- Commit: a0d8479b35101abe8214061345a8a6b88df5d711
-- Licence: MIT, see ../LICENSES.md

-- packages/shared/clickhouse/migrations/canonical/0057_create_billable_events.up.sql
CREATE TABLE IF NOT EXISTS events_full
(
    project_id String,
    trace_id String,
    span_id String,
    parent_span_id String,
    start_time DateTime64(6),
    end_time Nullable(DateTime64(6)),
    -- Core properties
    name String,
    type LowCardinality(String),
    environment LowCardinality(String) DEFAULT 'default',
    version String,
    release String,
    trace_name String,
    user_id String,
    session_id String,
    tags Array(String),
    level LowCardinality(String),
    status_message String,
    completion_start_time Nullable(DateTime64(6)),
    is_app_root Bool DEFAULT false,
    -- Updateable properties
    bookmarked Bool DEFAULT false,
    public Bool DEFAULT false,
    -- Prompt
    prompt_id String,
    prompt_name String,
    prompt_version Nullable(UInt16),
    -- Model
    model_id String,
    provided_model_name String,
    model_parameters String,
    -- Usage and Cost
    provided_usage_details Map(LowCardinality(String), UInt64),
    usage_details Map(LowCardinality(String), UInt64),
    provided_cost_details Map(LowCardinality(String), Decimal(18,12)),
    cost_details Map(LowCardinality(String), Decimal(18,12)),
    calculated_input_cost Decimal(18, 12) MATERIALIZED arraySum(mapValues(mapFilter(x -> positionCaseInsensitive(x.1, 'input') > 0, cost_details))),
    calculated_output_cost Decimal(18, 12) MATERIALIZED arraySum(mapValues(mapFilter(x -> positionCaseInsensitive(x.1, 'output') > 0, cost_details))),
    calculated_total_cost Decimal(18, 12) MATERIALIZED arraySum(mapValues(mapFilter(x -> positionCaseInsensitive(x.1, 'input') > 0 OR positionCaseInsensitive(x.1, 'output') > 0, cost_details))),
    total_cost Decimal(18, 12) ALIAS cost_details['total'],
    usage_pricing_tier_id Nullable(String),
    usage_pricing_tier_name Nullable(String),
    -- Tools
    tool_definitions Map(String, String),
    tool_calls Array(String),
    tool_call_names Array(String),
    -- I/O
    input String CODEC(ZSTD(3)),
    input_length UInt64 MATERIALIZED lengthUTF8(input),
    output String CODEC(ZSTD(3)),
    output_length UInt64 MATERIALIZED lengthUTF8(output),
    -- Metadata
    metadata_names Array(String),
    metadata_values Array(String),
    -- Experiment properties
    experiment_id String,
    experiment_name String,
    experiment_metadata_names Array(String),
    experiment_metadata_values Array(String),
    experiment_description String,
    experiment_dataset_id String,
    experiment_item_id String,
    experiment_item_version Nullable(DateTime64(6)),
    experiment_item_expected_output String,
    experiment_item_metadata_names Array(String),
    experiment_item_metadata_values Array(String),
    experiment_item_root_span_id String,
    -- Source metadata (Instrumentation)
    source LowCardinality(String),
    service_name String,
    service_version String,
    scope_name String,
    scope_version String,
    telemetry_sdk_language LowCardinality(String),
    telemetry_sdk_name String,
    telemetry_sdk_version String,
    -- Generic props
    blob_storage_file_path String,
    event_bytes UInt64,
    created_at DateTime64(6) DEFAULT now(),
    updated_at DateTime64(6) DEFAULT now(),
    event_ts DateTime64(6),
    is_deleted UInt8,
    -- Indexes
    INDEX idx_span_id span_id TYPE bloom_filter(0.01) GRANULARITY 1,
    INDEX idx_trace_id trace_id TYPE bloom_filter(0.01) GRANULARITY 1,
    INDEX idx_user_id user_id TYPE bloom_filter(0.01) GRANULARITY 1,
    INDEX idx_session_id session_id TYPE bloom_filter(0.01) GRANULARITY 1,
    INDEX idx_created_at created_at TYPE minmax GRANULARITY 1,
    INDEX idx_updated_at updated_at TYPE minmax GRANULARITY 1,
    INDEX idx_fts_input_low lower(input) TYPE text(tokenizer = splitByNonAlpha),
    INDEX idx_fts_output_low lower(output) TYPE text(tokenizer = splitByNonAlpha),
    INDEX idx_fts_metadata_values metadata_values TYPE text(tokenizer = splitByNonAlpha),
    INDEX idx_fts_metadata_names metadata_names TYPE text(tokenizer = splitByNonAlpha)
)
ENGINE = ReplacingMergeTree(event_ts, is_deleted)
PARTITION BY toYYYYMM(start_time)
PRIMARY KEY (project_id, toStartOfMinute(start_time), xxHash32(trace_id))
ORDER BY (project_id, toStartOfMinute(start_time), xxHash32(trace_id), span_id, start_time)
SAMPLE BY xxHash32(trace_id)
SETTINGS
    index_granularity_bytes = '64Mi', -- Default 10MiB. Prevents very small granules due to large rows.
    merge_max_block_size_bytes = '64Mi',
    enable_block_number_column = 1,
    enable_block_offset_column = 1,
    prewarm_mark_cache = 1,
    prewarm_primary_key_cache = 1,
    enable_full_text_index = 1;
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
CREATE MATERIALIZED VIEW IF NOT EXISTS billable_events_traces_mv
TO billable_events AS
SELECT
    now() AS ingested_at,
    project_id,
    'trace' AS event_type,
    trace_id AS event_id,
    min(start_time) AS event_time,
    sumIf(
        event_bytes,
        span_id = concat('t-', trace_id)
          AND (source LIKE '%-dual-write%' OR source LIKE '%-backfill')
    ) AS event_bytes,
    any(environment) AS environment
FROM events_full
WHERE is_deleted = 0
  AND trace_id != ''
  AND created_at >= now() - INTERVAL 48 HOUR
GROUP BY project_id, trace_id;

-- packages/shared/clickhouse/migrations/canonical/0057_create_billable_events.up.sql
CREATE MATERIALIZED VIEW IF NOT EXISTS billable_events_observations_mv
TO billable_events AS
SELECT
    now() AS ingested_at,
    project_id,
    'observation' AS event_type,
    concat(toString(length(trace_id)), ':', trace_id, ':', span_id) AS event_id,
    start_time AS event_time,
    event_bytes,
    environment
FROM events_full
WHERE is_deleted = 0
  AND NOT (
    span_id = concat('t-', trace_id)
    AND (source LIKE '%-dual-write%' OR source LIKE '%-backfill')
  )
  AND created_at >= now() - INTERVAL 48 HOUR;
