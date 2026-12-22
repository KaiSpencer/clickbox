-- Source: https://github.com/triggerdotdev/trigger.dev
-- Commit: 33ff850594f22d5bb0303c45cc9a5be500c6e039
-- Licence: Apache-2.0, see ../LICENSES.md

-- internal-packages/clickhouse/schema/036_create_queue_metrics_v1.sql
CREATE TABLE IF NOT EXISTS queue_metrics_raw_v1
(
  organization_id  LowCardinality(String),
  project_id       LowCardinality(String),
  environment_id   String CODEC(ZSTD(1)),
  queue_name       String CODEC(ZSTD(1)),
  concurrency_key  String DEFAULT '' CODEC(ZSTD(1)),  -- per-key attribution ('' = base/whole-queue row)
  event_time       DateTime CODEC(Delta(4), ZSTD(1)),
  order_key        UInt64 DEFAULT 0,                 -- stream-id composite (ms*1e6+seq), deltaSumTimestamp ordering key
  op               LowCardinality(String),          -- gauge | enqueue | started | ack | nack | dlq
  running          UInt32 DEFAULT 0,
  queued           UInt32 DEFAULT 0,
  queue_limit      UInt32 DEFAULT 0,
  env_running      UInt32 DEFAULT 0,
  env_queued       UInt32 DEFAULT 0,
  env_limit        UInt32 DEFAULT 0,
  throttled        UInt8  DEFAULT 0,                 -- 1 on a gauge emission with running>=limit AND queued>0
  ck_backlogged    UInt32 DEFAULT 0,                 -- gauge on CK queues: distinct concurrency keys with queued work
  ck_max_wait_ms   UInt32 DEFAULT 0,                 -- gauge on CK queues: most-starved key's head-of-line wait
  wait_ms          UInt32 DEFAULT 0,                 -- set on op='started' (scheduling delay)
  cumulative       UInt64 DEFAULT 0                  -- monotonic per-(queue,op) odometer on a counter op, diffed at read time
)
ENGINE = MergeTree()
PARTITION BY toDate(event_time)
ORDER BY (organization_id, project_id, environment_id, queue_name, event_time)
TTL event_time + INTERVAL 6 HOUR
SETTINGS non_replicated_deduplication_window = 1000, ttl_only_drop_parts = 1;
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
CREATE MATERIALIZED VIEW IF NOT EXISTS env_metrics_mv_v1
TO env_metrics_v1 AS
SELECT
  organization_id, project_id, environment_id,
  toStartOfInterval(event_time, INTERVAL 10 SECOND) AS bucket_start,
  max(env_queued)         AS max_env_queued,
  max(env_running)        AS max_env_running,
  max(env_limit)          AS max_env_limit,
  sum(throttled)          AS throttled_count,
  sumIf(wait_ms, op = 'started' AND concurrency_key = '')                 AS wait_ms_sum,
  countIf(op = 'started' AND wait_ms > 0 AND concurrency_key = '')        AS wait_ms_count,
  quantilesTDigestStateIf(0.5, 0.9, 0.95, 0.99)(wait_ms, op = 'started' AND wait_ms > 0 AND concurrency_key = '') AS wait_quantiles
FROM queue_metrics_raw_v1
GROUP BY organization_id, project_id, environment_id, bucket_start;

-- internal-packages/clickhouse/schema/016_add_task_events_search_v1.sql
CREATE TABLE IF NOT EXISTS task_events_v2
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
  -- NEW: Insert timestamp for partitioning (avoids "too many parts" errors from late-arriving events)
  inserted_at DateTime64(3) DEFAULT now64(3),
  INDEX idx_run_id run_id TYPE bloom_filter(0.001) GRANULARITY 1,
  INDEX idx_span_id span_id TYPE bloom_filter(0.001) GRANULARITY 1,
  INDEX idx_duration duration TYPE minmax GRANULARITY 1,
  INDEX idx_attributes_text attributes_text TYPE tokenbf_v1(32768, 3, 0) GRANULARITY 8
)
ENGINE = MergeTree
PARTITION BY toDate(inserted_at)
ORDER BY (environment_id, toUnixTimestamp(start_time), trace_id)
TTL toDateTime(expires_at) + INTERVAL 7 DAY
SETTINGS ttl_only_drop_parts = 1;
CREATE TABLE IF NOT EXISTS task_events_search_v1
(
  environment_id String,
  organization_id String,
  project_id String,
  triggered_timestamp DateTime64(9) CODEC(Delta(8), ZSTD(1)),
  trace_id String CODEC(ZSTD(1)),
  span_id String CODEC(ZSTD(1)),
  run_id String CODEC(ZSTD(1)),
  task_identifier String CODEC(ZSTD(1)),
  start_time DateTime64(9) CODEC(Delta(8), ZSTD(1)),
  inserted_at DateTime64(3),
  message String CODEC(ZSTD(1)),
  kind LowCardinality(String) CODEC(ZSTD(1)),
  status LowCardinality(String) CODEC(ZSTD(1)),
  duration UInt64 CODEC(ZSTD(1)),
  parent_span_id String CODEC(ZSTD(1)),
  attributes_text String CODEC(ZSTD(1)),
  INDEX idx_run_id run_id TYPE bloom_filter(0.001) GRANULARITY 1,
  INDEX idx_message_text_search lower(message) TYPE ngrambf_v1(3, 32768, 2, 0) GRANULARITY 1,
  INDEX idx_attributes_text_search lower(attributes_text) TYPE ngrambf_v1(3, 32768, 2, 0) GRANULARITY 1
)
ENGINE = MergeTree
PARTITION BY toDate(triggered_timestamp)
ORDER BY (organization_id, environment_id, triggered_timestamp, trace_id)
TTL toDateTime(triggered_timestamp) + INTERVAL 90 DAY
SETTINGS ttl_only_drop_parts = 1;
CREATE MATERIALIZED VIEW IF NOT EXISTS task_events_search_mv_v1
TO task_events_search_v1 AS
SELECT
  environment_id,
  organization_id,
  project_id,
  trace_id,
  span_id,
  run_id,
  task_identifier,
  start_time,
  inserted_at,
  message,
  kind,
  status,
  duration,
  parent_span_id,
  attributes_text,
  fromUnixTimestamp64Nano(toUnixTimestamp64Nano(start_time) + toInt64(duration)) AS triggered_timestamp
FROM task_events_v2
WHERE
    kind != 'DEBUG_EVENT'
    AND status != 'PARTIAL'
    AND NOT (kind = 'SPAN_EVENT' AND attributes_text = '{}')
    AND kind != 'ANCESTOR_OVERRIDE'
    AND message != 'trigger.dev/start';

-- internal-packages/clickhouse/schema/036_create_queue_metrics_v1.sql
CREATE TABLE IF NOT EXISTS queue_metrics_5m_v1
(
  organization_id  LowCardinality(String),
  project_id       LowCardinality(String),
  environment_id   String CODEC(ZSTD(1)),
  queue_name       String CODEC(ZSTD(1)),
  bucket_start     DateTime CODEC(Delta(4), ZSTD(1)),
  enqueue_delta    AggregateFunction(deltaSumTimestamp, UInt64, UInt64),
  started_delta    AggregateFunction(deltaSumTimestamp, UInt64, UInt64),
  ack_delta        AggregateFunction(deltaSumTimestamp, UInt64, UInt64),
  nack_delta       AggregateFunction(deltaSumTimestamp, UInt64, UInt64),
  dlq_delta        AggregateFunction(deltaSumTimestamp, UInt64, UInt64),
  throttled_count  SimpleAggregateFunction(sum, UInt64),
  max_queued       SimpleAggregateFunction(max, UInt32),
  max_running      SimpleAggregateFunction(max, UInt32),
  max_limit        SimpleAggregateFunction(max, UInt32),
  max_env_queued   SimpleAggregateFunction(max, UInt32),
  max_env_running  SimpleAggregateFunction(max, UInt32),
  max_env_limit    SimpleAggregateFunction(max, UInt32),
  max_ck_backlogged SimpleAggregateFunction(max, UInt32),
  max_ck_wait_ms   SimpleAggregateFunction(max, UInt32),
  wait_ms_sum      SimpleAggregateFunction(sum, UInt64),
  wait_ms_count    SimpleAggregateFunction(sum, UInt64),
  wait_quantiles   AggregateFunction(quantiles(0.5, 0.9, 0.95, 0.99), UInt32)
)
ENGINE = AggregatingMergeTree()
PARTITION BY toDate(bucket_start)
ORDER BY (organization_id, project_id, environment_id, queue_name, bucket_start)
TTL bucket_start + INTERVAL 30 DAY
SETTINGS ttl_only_drop_parts = 1, non_replicated_deduplication_window = 1000;
CREATE MATERIALIZED VIEW IF NOT EXISTS queue_metrics_5m_mv_v1
TO queue_metrics_5m_v1 AS
SELECT
  organization_id, project_id, environment_id, queue_name,
  toStartOfInterval(event_time, INTERVAL 5 MINUTE) AS bucket_start,
  deltaSumTimestampStateIf(cumulative, order_key, op = 'enqueue' AND concurrency_key = '') AS enqueue_delta,
  deltaSumTimestampStateIf(cumulative, order_key, op = 'started' AND concurrency_key = '') AS started_delta,
  deltaSumTimestampStateIf(cumulative, order_key, op = 'ack' AND concurrency_key = '')     AS ack_delta,
  deltaSumTimestampStateIf(cumulative, order_key, op = 'nack' AND concurrency_key = '')    AS nack_delta,
  deltaSumTimestampStateIf(cumulative, order_key, op = 'dlq' AND concurrency_key = '')     AS dlq_delta,
  sum(throttled)          AS throttled_count,
  max(queued)             AS max_queued,
  max(running)            AS max_running,
  max(queue_limit)        AS max_limit,
  max(env_queued)         AS max_env_queued,
  max(env_running)        AS max_env_running,
  max(env_limit)          AS max_env_limit,
  max(ck_backlogged)      AS max_ck_backlogged,
  max(ck_max_wait_ms)     AS max_ck_wait_ms,
  sumIf(wait_ms, op = 'started' AND concurrency_key = '')                 AS wait_ms_sum,
  countIf(op = 'started' AND wait_ms > 0 AND concurrency_key = '')        AS wait_ms_count,
  quantilesStateIf(0.5, 0.9, 0.95, 0.99)(wait_ms, op = 'started' AND wait_ms > 0 AND concurrency_key = '') AS wait_quantiles
FROM queue_metrics_raw_v1
GROUP BY organization_id, project_id, environment_id, queue_name, bucket_start;
