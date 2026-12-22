-- Source: https://github.com/triggerdotdev/trigger.dev
-- Commit: 33ff850594f22d5bb0303c45cc9a5be500c6e039
-- Licence: Apache-2.0, see LICENSES.md

-- internal-packages/clickhouse/schema/007_add_task_events_v1.sql
CREATE TABLE IF NOT EXISTS task_events_v1
(
  -- This the main "tenant" ID
  environment_id String,
  -- The organization ID here so we can do MV rollups of usage
  organization_id String,
  -- The project ID here so we can do MV rollups of usage
  project_id String,
  -- The task slug (e.g. "my-task")
  task_identifier String CODEC(ZSTD(1)),
  -- The non-friendly ID for the run
  run_id String CODEC(ZSTD(1)),
  -- nanoseconds since the epoch
  start_time DateTime64(9) CODEC(Delta(8), ZSTD(1)),
  trace_id   String CODEC(ZSTD(1)),
  span_id    String CODEC(ZSTD(1)),
  -- will be an empty string for root spans
  parent_span_id String CODEC(ZSTD(1)),
  -- Log body, event name, or span name
  message String CODEC(ZSTD(1)),
  -- this is the new level column, can be
  -- SPAN, SPAN_EVENT, DEBUG_EVENT, LOG_DEBUG, LOG_LOG, LOG_SUCCESS, LOG_INFO, LOG_WARN, LOG_ERROR, ANCESTOR_OVERRIDE
  kind LowCardinality(String) CODEC(ZSTD(1)),
  -- isError, isPartial, isCancelled will now be in this status column
  -- OK, ERROR, PARTIAL, CANCELLED
  status LowCardinality(String) CODEC(ZSTD(1)),
  -- span/log/event attributes and resource attributes
  -- includes error attributes, gen_ai attributes, and other attributes
  attributes JSON CODEC(ZSTD(1)),
  attributes_text String MATERIALIZED toJSONString(attributes),
  -- This is the metadata column, includes style for styling the event in the UI
  -- is a JSON stringified object, e.g. {"style":{"icon":"play","variant":"primary"},"error":{"message":"Error message","attributes":{"error.type":"ErrorType","error.code":"123"}}}
  metadata String CODEC(ZSTD(1)),
  -- nanoseconds since the start time, only non-zero for spans
  duration UInt64 CODEC(ZSTD(1)),
  -- The TTL for the event, will be deleted 7 days after the event expires
  expires_at DateTime64(3),
  INDEX idx_run_id run_id TYPE bloom_filter(0.001) GRANULARITY 1,
  INDEX idx_span_id span_id TYPE bloom_filter(0.001) GRANULARITY 1,
  INDEX idx_duration duration TYPE minmax GRANULARITY 1,
  INDEX idx_attributes_text attributes_text TYPE tokenbf_v1(32768, 3, 0) GRANULARITY 8
)
ENGINE = MergeTree
PARTITION BY toDate(start_time)
ORDER BY (environment_id, toUnixTimestamp(start_time), trace_id)
TTL toDateTime(expires_at) + INTERVAL 7 DAY
SETTINGS ttl_only_drop_parts = 1;

-- internal-packages/clickhouse/schema/002_create_smoke_test.sql
CREATE TABLE IF NOT EXISTS smoke_test (
    id UUID DEFAULT generateUUIDv4(),
    timestamp DateTime64(3) DEFAULT now64(3),
    message String,
    number UInt32
) ENGINE = MergeTree()
ORDER BY (timestamp, id);

-- internal-packages/clickhouse/schema/023_create_error_occurrences_v1.sql
CREATE TABLE
  error_occurrences_v1 (
    organization_id String,
    project_id String,
    environment_id String,
    task_identifier String,
    error_fingerprint String,
    task_version String,
    minute DateTime,
    error_type String,
    error_message String,
    stack_trace String,
    count UInt64,
    INDEX idx_error_type_search lower(error_type) TYPE ngrambf_v1 (3, 32768, 2, 0) GRANULARITY 1,
    INDEX idx_error_message_search lower(error_message) TYPE ngrambf_v1 (3, 32768, 2, 0) GRANULARITY 1
  ) ENGINE = SummingMergeTree (count)
PARTITION BY
  toDate (minute)
ORDER BY
  (
    organization_id,
    project_id,
    environment_id,
    task_identifier,
    error_fingerprint,
    task_version,
    minute
  ) TTL minute + INTERVAL 90 DAY SETTINGS index_granularity = 8192;

-- internal-packages/clickhouse/schema/036_create_queue_metrics_v1.sql
CREATE TABLE IF NOT EXISTS env_metrics_v1
(
  organization_id  LowCardinality(String),
  project_id       LowCardinality(String),
  environment_id   String CODEC(ZSTD(1)),
  bucket_start     DateTime CODEC(Delta(4), ZSTD(1)),
  max_env_queued   SimpleAggregateFunction(max, UInt32),
  max_env_running  SimpleAggregateFunction(max, UInt32),
  max_env_limit    SimpleAggregateFunction(max, UInt32),
  throttled_count  SimpleAggregateFunction(sum, UInt64),
  wait_ms_sum      SimpleAggregateFunction(sum, UInt64),
  wait_ms_count    SimpleAggregateFunction(sum, UInt64),
  wait_quantiles   AggregateFunction(quantilesTDigest(0.5, 0.9, 0.95, 0.99), UInt32)
)
ENGINE = AggregatingMergeTree()
PARTITION BY toDate(bucket_start)
ORDER BY (organization_id, project_id, environment_id, bucket_start)
TTL bucket_start + INTERVAL 30 DAY
SETTINGS ttl_only_drop_parts = 1, non_replicated_deduplication_window = 1000;

-- internal-packages/clickhouse/schema/004_create_task_runs_v2.sql
CREATE TABLE task_runs_v2
(
  /*  ─── ids & hierarchy ─────────────────────────────────────── */
  environment_id            String,
  organization_id           String,
  project_id                String,
  run_id                    String,
  
  environment_type          LowCardinality(String),
  friendly_id               String,
  attempt                   UInt8     DEFAULT 1,

  /*  ─── enums / status ──────────────────────────────────────── */
  engine                    LowCardinality(String),
  status                    LowCardinality(String),

  /*  ─── queue / concurrency / schedule ─────────────────────── */
  task_identifier           String,
  queue                     String,

  schedule_id               String,
  batch_id                  String,

  /*  ─── related runs ─────────────────────────────────────────────── */
  root_run_id               String,
  parent_run_id             String,
  depth                     UInt8 DEFAULT 0,

  /*  ─── telemetry ─────────────────────────────────────────────── */
  span_id                   String,
  trace_id                  String,
  idempotency_key           String,

  /*  ─── timing ─────────────────────────────────────────────── */
  created_at         DateTime64(3),
  updated_at         DateTime64(3),
  started_at         Nullable(DateTime64(3)),
  executed_at        Nullable(DateTime64(3)),
  completed_at       Nullable(DateTime64(3)),
  delay_until        Nullable(DateTime64(3)),
  queued_at          Nullable(DateTime64(3)),
  expired_at         Nullable(DateTime64(3)),
  expiration_ttl     String,

  /*  ─── cost / usage ───────────────────────────────────────── */
  usage_duration_ms  UInt32  DEFAULT 0,
  cost_in_cents      Float64 DEFAULT 0,
  base_cost_in_cents Float64 DEFAULT 0,

  /*  ─── payload & context ──────────────────────────────────── */
  output             JSON(max_dynamic_paths = 1024),
  error              JSON(max_dynamic_paths = 64),

  /*  ─── tagging / versions ─────────────────────────────────── */
  tags               Array(String) CODEC(ZSTD(1)),
  task_version       String CODEC(LZ4),
  sdk_version        String CODEC(LZ4),
  cli_version        String CODEC(LZ4),
  machine_preset     LowCardinality(String) CODEC(LZ4),

  is_test            UInt8 DEFAULT 0,

  /*  ─── commit lsn ─────────────────────────────────────────────── */
  _version            UInt64,
  _is_deleted         UInt8 DEFAULT 0
)
ENGINE = ReplacingMergeTree(_version, _is_deleted)
PARTITION BY toYYYYMM(created_at)
ORDER BY (organization_id, project_id, environment_id, created_at, run_id)
SETTINGS enable_json_type = 1;

-- internal-packages/clickhouse/schema/019_create_metrics_v1.sql
CREATE TABLE IF NOT EXISTS metrics_v1
(
  organization_id     LowCardinality(String),
  project_id          LowCardinality(String),
  environment_id      String CODEC(ZSTD(1)),
  metric_name         LowCardinality(String),
  metric_type         LowCardinality(String),
  metric_subject      String CODEC(ZSTD(1)),
  bucket_start        DateTime CODEC(Delta(4), ZSTD(1)),
  value               Float64 DEFAULT 0 CODEC(ZSTD(1)),
  attributes          JSON(
    `trigger.run_id` String,
    `trigger.task_slug` String,
    `trigger.attempt_number` Int64,
    `trigger.environment_type` LowCardinality(String),
    `trigger.machine_id` String,
    `trigger.machine_name` LowCardinality(String),
    `trigger.worker_id` String,
    `trigger.worker_version` String,
    `system.cpu.logical_number` String,
    `system.cpu.state` LowCardinality(String),
    `system.memory.state` LowCardinality(String),
    `system.device` String,
    `system.filesystem.type` LowCardinality(String),
    `system.filesystem.mountpoint` String,
    `system.filesystem.mode` LowCardinality(String),
    `system.filesystem.state` LowCardinality(String),
    `disk.io.direction` LowCardinality(String),
    `process.cpu.state` LowCardinality(String),
    `network.io.direction` LowCardinality(String),
    max_dynamic_paths=8
  ),
  INDEX idx_run_id attributes.trigger.run_id TYPE bloom_filter(0.001) GRANULARITY 1,
  INDEX idx_task_slug attributes.trigger.task_slug TYPE bloom_filter(0.001) GRANULARITY 1
)
ENGINE = MergeTree()
PARTITION BY toDate(bucket_start)
ORDER BY (organization_id, project_id, environment_id, metric_name, metric_subject, bucket_start)
TTL bucket_start + INTERVAL 60 DAY
SETTINGS ttl_only_drop_parts = 1;
