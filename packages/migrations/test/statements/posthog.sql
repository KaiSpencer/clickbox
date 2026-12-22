-- Source: https://github.com/PostHog/posthog
-- Commit: 91bf421c3992a75773e7b2a5194978f76b57fa22
-- Licence: MIT, see LICENSES.md

-- posthog/clickhouse/test/__snapshots__/test_schema.ambr
CREATE TABLE IF NOT EXISTS metrics1
  (
      `time_bucket` DateTime MATERIALIZED toStartOfDay(timestamp),
      `uuid` String,
      `team_id` Int32,
      `trace_id` String,
      `span_id` String,
      `trace_flags` Int32,
      `timestamp` DateTime64(6),
      `observed_timestamp` DateTime64(6),
      `created_at` DateTime64(6) MATERIALIZED now(),
      `service_name` LowCardinality(String),
      `metric_name` LowCardinality(String),
      `metric_type` LowCardinality(String),
      `value` Float64 CODEC(Gorilla),
      `count` UInt64 DEFAULT 1 CODEC(T64),
      `histogram_bounds` Array(Float64),
      `histogram_counts` Array(UInt64),
      `unit` LowCardinality(String),
      `aggregation_temporality` LowCardinality(String),
      `is_monotonic` Bool DEFAULT false,
      `resource_attributes` Map(LowCardinality(String), String),
      `resource_fingerprint` UInt64 MATERIALIZED cityHash64(resource_attributes),
      `instrumentation_scope` String,
      `attributes_map_str` Map(LowCardinality(String), String),
      `attributes_map_float` Map(LowCardinality(String), Float64),
      `time_minute` DateTime ALIAS toStartOfMinute(timestamp),
      `attributes` Map(String, String) ALIAS mapApply((k, v) -> (left(k, -5), v), attributes_map_str),
      INDEX idx_metric_name_set metric_name TYPE set(100) GRANULARITY 1,
      INDEX idx_metric_type_set metric_type TYPE set(10) GRANULARITY 1,
      INDEX idx_attributes_str_keys mapKeys(attributes_map_str) TYPE bloom_filter(0.01) GRANULARITY 1,
      INDEX idx_attributes_str_values mapValues(attributes_map_str) TYPE bloom_filter(0.001) GRANULARITY 1,
      INDEX idx_observed_minmax observed_timestamp TYPE minmax GRANULARITY 1,
      PROJECTION projection_aggregate_counts
      (
          SELECT
              team_id,
              time_bucket,
              toStartOfMinute(timestamp),
              service_name,
              metric_name,
              metric_type,
              resource_fingerprint,
              count() AS event_count,
              sum(value) AS total_value,
              min(value) AS min_value,
              max(value) AS max_value
          GROUP BY
              team_id,
              time_bucket,
              toStartOfMinute(timestamp),
              service_name,
              metric_name,
              metric_type,
              resource_fingerprint
      )
  )
  ENGINE = MergeTree()
  PARTITION BY toDate(timestamp)
  PRIMARY KEY (team_id, time_bucket, service_name, metric_name, resource_fingerprint, timestamp)
  ORDER BY (team_id, time_bucket, service_name, metric_name, resource_fingerprint, timestamp)
  SETTINGS
      index_granularity_bytes = 104857600,
      index_granularity = 8192,
      ttl_only_drop_parts = 1;

-- posthog/clickhouse/test/__snapshots__/test_schema.ambr
CREATE TABLE IF NOT EXISTS person_distinct_id
  (
      distinct_id VARCHAR,
      person_id UUID,
      team_id Int64,
      _sign Int8 DEFAULT 1,
      is_deleted Int8 ALIAS if(_sign==-1, 1, 0)
  , _timestamp DateTime
  , _offset UInt64
  ) ENGINE = CollapsingMergeTree(_sign)
  Order By (team_id, distinct_id, person_id);

-- posthog/clickhouse/test/__snapshots__/test_schema.ambr
CREATE TABLE IF NOT EXISTS sharded_warehouse_object_reads_daily
  (
      team_id Int64,
      day Date,
      read_kind Enum8('read' = 1, 'refresh' = 2),
      subject_kind Enum8('saved_query' = 1, 'table' = 2),
      subject_id String,
      workflow_id String,
      lc_kind LowCardinality(String),
      lc_product LowCardinality(String),
      lc_feature LowCardinality(String),
      lc_access_method LowCardinality(String),
      source LowCardinality(String),
      scene LowCardinality(String),
      has_user_id Bool,
      read_alone Bool,
      requests AggregateFunction(uniq, String),
      users AggregateFunction(uniq, Int64),
      read_count SimpleAggregateFunction(sum, UInt64),
      duration_ms_sum SimpleAggregateFunction(sum, UInt64),
      read_bytes_sum SimpleAggregateFunction(sum, UInt64),
      duration_ms_quantiles AggregateFunction(quantiles(0.5, 0.9), UInt64),
      read_bytes_quantiles AggregateFunction(quantiles(0.5, 0.9), UInt64),
      max_event_time SimpleAggregateFunction(max, DateTime)
  ) ENGINE = AggregatingMergeTree()
  PARTITION BY toYYYYMMDD(day)
  ORDER BY (team_id, day, read_kind, subject_kind, subject_id, workflow_id, lc_kind, lc_product, lc_feature, lc_access_method, source, scene, has_user_id, read_alone)
  TTL day + INTERVAL 60 DAY
  SETTINGS ttl_only_drop_parts = 1;

-- posthog/clickhouse/test/__snapshots__/test_schema.ambr
CREATE TABLE IF NOT EXISTS sharded_flag_evaluations
  (
      uuid UUID,
      event LowCardinality(String),
      properties String,
      timestamp DateTime64(6, 'UTC'),
      team_id Int64,
      distinct_id String,
      created_at DateTime64(6, 'UTC'),
      person_id UUID,
      person_properties String DEFAULT '{}',
      person_created_at DateTime64(3),
      inserted_at DateTime64(6, 'UTC') DEFAULT timestamp,
      person_mode Enum8('full' = 0, 'propertyless' = 1, 'force_upgrade' = 2)
      , $group_0 String DEFAULT replaceRegexpAll(JSONExtractRaw(properties, '$group_0'), '^"|"$', '') COMMENT 'column_materializer::$group_0'
      , $group_1 String DEFAULT replaceRegexpAll(JSONExtractRaw(properties, '$group_1'), '^"|"$', '') COMMENT 'column_materializer::$group_1'
      , $group_2 String DEFAULT replaceRegexpAll(JSONExtractRaw(properties, '$group_2'), '^"|"$', '') COMMENT 'column_materializer::$group_2'
      , $group_3 String DEFAULT replaceRegexpAll(JSONExtractRaw(properties, '$group_3'), '^"|"$', '') COMMENT 'column_materializer::$group_3'
      , $group_4 String DEFAULT replaceRegexpAll(JSONExtractRaw(properties, '$group_4'), '^"|"$', '') COMMENT 'column_materializer::$group_4'
      , flag_key String DEFAULT replaceRegexpAll(JSONExtractRaw(properties, '$feature_flag'), '^"|"$', '') COMMENT 'column_materializer::properties::$feature_flag'
      , response LowCardinality(String) DEFAULT replaceRegexpAll(JSONExtractRaw(properties, '$feature_flag_response'), '^"|"$', '') COMMENT 'column_materializer::properties::$feature_flag_response'
      , session_id String DEFAULT replaceRegexpAll(JSONExtractRaw(properties, '$session_id'), '^"|"$', '') COMMENT 'column_materializer::properties::$session_id'
      , request_id String DEFAULT replaceRegexpAll(JSONExtractRaw(properties, '$feature_flag_request_id'), '^"|"$', '') COMMENT 'column_materializer::properties::$feature_flag_request_id'
      , properties_group_custom Map(String, String) MATERIALIZED mapSort( mapFilter((key, _) -> key NOT LIKE '$%' AND key NOT IN ('token', 'distinct_id', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'gclid', 'gad_source', 'gclsrc', 'dclid', 'gbraid', 'wbraid', 'fbclid', 'msclkid', 'twclid', 'li_fat_id', 'mc_cid', 'igshid', 'ttclid', 'rdt_cid', 'epik', 'qclid', 'sccid', 'irclid', '_kx'), CAST(JSONExtractKeysAndValues(properties, 'String'), 'Map(String, String)')) )
      , INDEX properties_group_custom_keys_bf mapKeys(properties_group_custom) TYPE bloom_filter
      , INDEX properties_group_custom_values_bf mapValues(properties_group_custom) TYPE bloom_filter
      , properties_group_feature_flags Map(LowCardinality(String), LowCardinality(String)) MATERIALIZED mapSort( mapFilter((key, _) -> key like '$feature/%', CAST(JSONExtractKeysAndValues(properties, 'String'), 'Map(LowCardinality(String), LowCardinality(String))')) )
      , person_properties_map_custom Map(String, String) MATERIALIZED mapSort( mapFilter((key, _) -> key NOT LIKE '$%', CAST(JSONExtractKeysAndValues(person_properties, 'String'), 'Map(String, String)')) )
      , INDEX person_properties_map_custom_keys_bf mapKeys(person_properties_map_custom) TYPE bloom_filter
      , INDEX person_properties_map_custom_values_bf mapValues(person_properties_map_custom) TYPE bloom_filter
      , INDEX distinct_id_idx distinct_id TYPE bloom_filter(0.01) GRANULARITY 1
      , INDEX person_id_idx   person_id   TYPE bloom_filter(0.01) GRANULARITY 1
      , INDEX session_id_idx  session_id  TYPE bloom_filter(0.01) GRANULARITY 1
      , INDEX request_id_idx  request_id  TYPE bloom_filter(0.01) GRANULARITY 1
      , INDEX inserted_at_idx inserted_at TYPE minmax GRANULARITY 1
  , _timestamp DateTime
  , _offset UInt64
  , _partition UInt64
  )
  ENGINE = ReplacingMergeTree(_timestamp)
  -- Monthly, matching the events family. Daily partitions would put one partition
  -- under the TTL for each retained day, and enough parts across them to strain merges. The cost
  -- is coarser expiry: with ttl_only_drop_parts a part only drops once its newest
  -- row expires, so rows survive up to a month past the TTL.
  PARTITION BY toYYYYMM(timestamp)
  ORDER BY (team_id, flag_key, toDate(timestamp), cityHash64(distinct_id), cityHash64(uuid))
  SETTINGS ttl_only_drop_parts = 1, materialize_ttl_recalculate_only = 1, map_serialization_version = 'with_buckets', max_buckets_in_map = 32;

-- posthog/clickhouse/test/__snapshots__/test_schema.ambr
CREATE TABLE IF NOT EXISTS ingestion_warnings_v2
  (
      team_id Int64,
      source LowCardinality(String),
      type LowCardinality(String),
      details String,
      timestamp DateTime64(6, 'UTC'),
      category LowCardinality(String) DEFAULT coalesce(nullIf(JSONExtractString(details, 'category'), ''), 'unknown'),
      severity LowCardinality(String) DEFAULT coalesce(nullIf(JSONExtractString(details, 'severity'), ''), 'warning'),
      pipeline_step LowCardinality(String) DEFAULT coalesce(nullIf(JSONExtractString(details, 'pipelineStep'), ''), 'unknown'),
      event_uuid Nullable(UUID) DEFAULT toUUIDOrNull(JSONExtractString(details, 'eventUuid')),
      distinct_id Nullable(String) DEFAULT nullIf(JSONExtractString(details, 'distinctId'), ''),
      group_key Nullable(String) DEFAULT nullIf(JSONExtractString(details, 'groupKey'), ''),
      person_id Nullable(UUID) DEFAULT toUUIDOrNull(JSONExtractString(details, 'personId')),
      _timestamp DateTime,
      _offset UInt64,
      _partition UInt64
  ) ENGINE = MergeTree()
  PARTITION BY toYYYYMM(timestamp)
  ORDER BY (team_id, type, timestamp);

-- posthog/clickhouse/test/__snapshots__/test_schema.ambr
CREATE TABLE IF NOT EXISTS metrics4_series
  (
      `team_id` Int32,
      `metric_name` LowCardinality(String),
      `series_fingerprint` UInt64 CODEC(Delta(8), Default),
      `metric_type` LowCardinality(String),
      `unit` LowCardinality(String),
      `aggregation_temporality` LowCardinality(String),
      `is_monotonic` Bool DEFAULT false,
      `service_name` LowCardinality(String),
      `instrumentation_scope` String,
      `resource_attributes` Map(LowCardinality(String), String),
      `resource_fingerprint` UInt64 MATERIALIZED cityHash64(resource_attributes),
      `attributes` Map(LowCardinality(String), String),
      `timestamp` DateTime64(6),
      `time_bucket` DateTime MATERIALIZED toStartOfHour(timestamp),
      `original_expiry_timestamp` DateTime64(6),
      INDEX idx_service_set service_name TYPE set(1000) GRANULARITY 1,
      INDEX idx_resource_fingerprint resource_fingerprint TYPE bloom_filter(0.01) GRANULARITY 1,
      INDEX idx_attr_keys mapKeys(attributes) TYPE bloom_filter(0.01) GRANULARITY 1,
      INDEX idx_attr_values mapValues(attributes) TYPE bloom_filter(0.01) GRANULARITY 1,
      INDEX idx_timestamp_minmax timestamp TYPE minmax GRANULARITY 1,
      INDEX idx_time_bucket_minmax time_bucket TYPE minmax GRANULARITY 1,
      PROJECTION services_by_hour
      (
          SELECT
              team_id,
              time_bucket,
              service_name,
              uniqExact(metric_name),
              uniq(series_fingerprint),
              max(timestamp)
          GROUP BY team_id, time_bucket, service_name
      )
  )
  ENGINE = ReplacingMergeTree(timestamp)
  PARTITION BY toStartOfWeek(original_expiry_timestamp)
  ORDER BY (team_id, metric_name, series_fingerprint, time_bucket)
  TTL original_expiry_timestamp
  SETTINGS
      index_granularity = 1024,
      ttl_only_drop_parts = 1,
      deduplicate_merge_projection_mode = 'rebuild';
