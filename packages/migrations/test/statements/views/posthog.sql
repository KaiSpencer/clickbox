-- Source: https://github.com/PostHog/posthog
-- Commit: 91bf421c3992a75773e7b2a5194978f76b57fa22
-- Licence: MIT, see ../LICENSES.md

-- posthog/clickhouse/test/__snapshots__/test_schema.ambr
CREATE TABLE IF NOT EXISTS logs34
  (
      `time_bucket` DateTime MATERIALIZED toStartOfDay(timestamp),
      `original_expiry_timestamp` DateTime64(6),
      `uuid` String,
      `team_id` Int32,
      `trace_id` String,
      `span_id` String,
      `trace_flags` Int32,
      `timestamp` DateTime64(6) CODEC(DoubleDelta),
      `observed_timestamp` DateTime64(6),
      `created_at` DateTime64(6) MATERIALIZED now(),
      `body` String,
      `severity_text` LowCardinality(String),
      `severity_number` Int32,
      `service_name` LowCardinality(String),
      `resource_attributes` Map(LowCardinality(String), String),
      `resource_fingerprint` UInt64 MATERIALIZED cityHash64(resource_attributes),
      `instrumentation_scope` String,
      `event_name` String,
      `attributes_map_str` Map(LowCardinality(String), String),
      `level` String ALIAS severity_text,
      `mat_body_ipv4_matches` Array(String) ALIAS extractAll(body, '(\d\.((25[0-5]|(2[0-4]|1(0, 1)[0-9])(0, 1)[0-9])\.)(2, 2)([0-9]))'),
      `time_minute` DateTime ALIAS toStartOfMinute(timestamp),
      `attributes` Map(LowCardinality(String), String) ALIAS mapApply((k, v) -> (left(k, -5), v), attributes_map_str),
      `attributes_map_float` Map(LowCardinality(String), Float64) MATERIALIZED mapFilter((k, v) -> (v IS NOT NULL), mapApply((k, v) -> (concat(left(k, -5), '__float'), toFloat64OrNull(v)), attributes_map_str)),
      `attributes_map_datetime` Map(LowCardinality(String), DateTime64(6)) MATERIALIZED mapFilter((k, v) -> (v IS NOT NULL), mapApply((k, v) -> (concat(left(k, -5), '__datetime'), parseDateTimeBestEffortOrNull(v, 6)), attributes_map_str)),
      `_partition` UInt32,
      `_topic` String,
      `_offset` UInt64,
      `_bytes_uncompressed` UInt64,
      `_bytes_compressed` UInt64,
      `_record_count` UInt64,
      `pattern` String,
      `pattern_version` UInt8,
      `internal_source` LowCardinality(String) DEFAULT '',
      `auth_type` LowCardinality(String) DEFAULT '',
      `_source_topic` String,
      `_source_partition` UInt32,
      INDEX idx_severity_text_set severity_text TYPE set(10) GRANULARITY 1,
      INDEX idx_attributes_str_keys mapKeys(attributes_map_str) TYPE bloom_filter(0.01) GRANULARITY 1,
      INDEX idx_attributes_str_values mapValues(attributes_map_str) TYPE bloom_filter(0.001) GRANULARITY 1,
      INDEX idx_mat_body_ipv4_matches mat_body_ipv4_matches TYPE bloom_filter(0.01) GRANULARITY 1,
      INDEX idx_body_ngram3 lower(body) TYPE ngrambf_v1(3, 25000, 2, 0) GRANULARITY 1,
      INDEX idx_uuid_bloom uuid TYPE bloom_filter(0.01) GRANULARITY 1,
      INDEX idx_observed_minmax observed_timestamp TYPE minmax GRANULARITY 1,
      INDEX idx_timestamp_minmax timestamp TYPE minmax GRANULARITY 1,
      PROJECTION projection_aggregate_counts
      (
          SELECT
              team_id,
              time_bucket,
              toStartOfMinute(timestamp),
              service_name,
              severity_text,
              resource_fingerprint,
              count() AS event_count
          GROUP BY
              team_id,
              time_bucket,
              toStartOfMinute(timestamp),
              service_name,
              severity_text,
              resource_fingerprint
      )
  )
  ENGINE = MergeTree()
  PARTITION BY toDate(original_expiry_timestamp)
  PRIMARY KEY (team_id, time_bucket, service_name, resource_fingerprint, severity_text, timestamp)
  ORDER BY (team_id, time_bucket, service_name, resource_fingerprint, severity_text, timestamp)
  TTL original_expiry_timestamp
  SETTINGS
      allow_experimental_reverse_key = 1,
      index_granularity_bytes = 104857600,
      index_granularity = 8192,
      ttl_only_drop_parts = 1,
      add_minmax_index_for_numeric_columns = 1,
      map_serialization_version = 'with_buckets';
CREATE TABLE IF NOT EXISTS logs_volume_buckets
  (
      `team_id` Int32,
      `time_bucket` DateTime('UTC') CODEC(DoubleDelta, ZSTD(1)),
      `service_name` LowCardinality(String),
      `namespace` LowCardinality(String),
      `environment` LowCardinality(String),
      `severity_text` LowCardinality(String),
      `internal_source` LowCardinality(String),
      `retention_days` SimpleAggregateFunction(max, UInt16),
      `log_count` SimpleAggregateFunction(sum, UInt64)
  )
  ENGINE = AggregatingMergeTree()
  PARTITION BY toDate(time_bucket)
  ORDER BY (team_id, time_bucket, service_name, namespace, environment, severity_text, internal_source)
  PRIMARY KEY (team_id, time_bucket, service_name, namespace, environment, severity_text)
  SETTINGS index_granularity = 8192, ttl_only_drop_parts = 0;
CREATE MATERIALIZED VIEW IF NOT EXISTS logs34_to_volume_buckets TO logs_volume_buckets
  (
      `team_id` Int32,
      `time_bucket` DateTime('UTC'),
      `service_name` LowCardinality(String),
      `namespace` LowCardinality(String),
      `environment` LowCardinality(String),
      `severity_text` LowCardinality(String),
      `internal_source` LowCardinality(String),
      `retention_days` SimpleAggregateFunction(max, UInt16),
      `log_count` SimpleAggregateFunction(sum, UInt64)
  )
  AS SELECT
      team_id,
      time_bucket,
      service_name,
      namespace,
      environment,
      severity_text,
      internal_source,
      maxSimpleState(retention_days) AS retention_days,
      sumSimpleState(1) AS log_count
  FROM
  (
      SELECT
          team_id,
          toStartOfInterval(timestamp, toIntervalSecond(300), 'UTC') AS time_bucket,
          service_name,
          if(
              resource_attributes['k8s.namespace.name'] != '',
              resource_attributes['k8s.namespace.name'],
              resource_attributes['service.namespace']
          ) AS namespace,
          if(
              resource_attributes['deployment.environment.name'] != '',
              resource_attributes['deployment.environment.name'],
              if(
                  resource_attributes['deployment.environment'] != '',
                  resource_attributes['deployment.environment'],
                  resource_attributes['env']
              )
          ) AS environment,
          lower(severity_text) AS severity_text,
          internal_source,
          toUInt16(least(intDiv(greatest(dateDiff('microsecond', time_bucket, original_expiry_timestamp), 0) + 86399999999, 86400000000), 3650)) AS retention_days
      FROM logs34
  )
  GROUP BY team_id, time_bucket, service_name, namespace, environment, severity_text, internal_source;
