-- Source: https://github.com/gitlabhq/gitlabhq
-- Commit: d7b9a6176ab4e279465ba3ee09922cde2b74de47
-- Licence: MIT, see LICENSES.md

-- db/click_house/main.sql
CREATE TABLE ci_finished_builds
(
    `id` UInt64 DEFAULT 0,
    `project_id` UInt64 DEFAULT 0,
    `pipeline_id` UInt64 DEFAULT 0,
    `status` LowCardinality(String) DEFAULT '',
    `created_at` DateTime64(6, 'UTC') DEFAULT 0,
    `queued_at` DateTime64(6, 'UTC') DEFAULT 0,
    `finished_at` DateTime64(6, 'UTC') DEFAULT 0,
    `started_at` DateTime64(6, 'UTC') DEFAULT 0,
    `runner_id` UInt64 DEFAULT 0,
    `runner_manager_system_xid` String DEFAULT '',
    `runner_run_untagged` Bool DEFAULT false,
    `runner_type` UInt8 DEFAULT 0,
    `runner_manager_version` LowCardinality(String) DEFAULT '',
    `runner_manager_revision` LowCardinality(String) DEFAULT '',
    `runner_manager_platform` LowCardinality(String) DEFAULT '',
    `runner_manager_architecture` LowCardinality(String) DEFAULT '',
    `duration` Int64 MATERIALIZED if((started_at > 0) AND (finished_at > started_at), age('ms', started_at, finished_at), 0),
    `queueing_duration` Int64 MATERIALIZED if((queued_at > 0) AND (started_at > queued_at), age('ms', queued_at, started_at), 0),
    `root_namespace_id` UInt64 DEFAULT 0,
    `name` String DEFAULT '',
    `date` Date32 MATERIALIZED toStartOfMonth(finished_at),
    `runner_owner_namespace_id` UInt64 DEFAULT 0,
    `stage_id` UInt64 DEFAULT 0,
    `stage_name` String DEFAULT '',
    `version` DateTime64(6, 'UTC') DEFAULT now64(6, 'UTC'),
    `deleted` Bool DEFAULT false,
    `group_name` String DEFAULT '',
    `namespace_path` String DEFAULT '0/',
    `failure_reason` LowCardinality(String) DEFAULT '',
    `when` LowCardinality(String) DEFAULT '',
    `manual` Bool DEFAULT false,
    `allow_failure` Bool DEFAULT false,
    `user_id` UInt64 DEFAULT 0,
    `artifacts_filename` String DEFAULT '',
    `artifacts_size` UInt64 DEFAULT 0,
    `retries_count` UInt16 DEFAULT 0,
    `runner_tags` Array(String) DEFAULT [],
    `job_definition_id` UInt64 DEFAULT 0,
    PROJECTION by_project_pipeline_finished_at_name_v2
    (
        SELECT
            id,
            project_id,
            pipeline_id,
            status,
            created_at,
            finished_at,
            started_at,
            name,
            stage_name,
            version,
            deleted,
            group_name,
            namespace_path,
            duration,
            queueing_duration
        ORDER BY
            project_id,
            pipeline_id,
            finished_at,
            name,
            id,
            version
    ),
    PROJECTION build_stats_by_project_pipeline_finished_at_name_stage_name
    (
        SELECT
            project_id,
            pipeline_id,
            finished_at,
            name,
            stage_name,
            countIf(status = 'success') AS success_count,
            countIf(status = 'failed') AS failed_count,
            countIf(status = 'canceled') AS canceled_count,
            count() AS total_count,
            sum(duration) AS sum_duration,
            avg(duration) AS avg_duration,
            quantile(0.95)(duration) AS p95_duration,
            quantilesTDigest(0.5, 0.75, 0.9, 0.99)(duration) AS duration_quantiles
        GROUP BY
            project_id,
            pipeline_id,
            finished_at,
            name,
            stage_name
    )
)
ENGINE = ReplacingMergeTree(version, deleted)
PARTITION BY toYear(finished_at)
ORDER BY (status, runner_type, project_id, finished_at, id)
SETTINGS index_granularity = 8192, use_async_block_ids_cache = true, deduplicate_merge_projection_mode = 'rebuild';

-- db/click_house/main.sql
CREATE TABLE query_log_usage
(
    `event_time` DateTime64(6, 'UTC') CODEC(Delta(8), ZSTD(1)),
    `query_id` String CODEC(ZSTD(1)),
    `root_namespace_id` Int64 CODEC(ZSTD(1)),
    `organization_id` Int64 CODEC(ZSTD(1)),
    `user_id` Int64 CODEC(ZSTD(1)),
    `correlation_id` String CODEC(ZSTD(1)),
    `application` LowCardinality(String),
    `feature_category` LowCardinality(String),
    `query_kind` LowCardinality(String),
    `databases` Array(LowCardinality(String)),
    `tables` Array(LowCardinality(String)),
    `query_duration_ms` Int64 CODEC(ZSTD(1)),
    `read_rows` Int64 CODEC(ZSTD(1)),
    `read_bytes` Int64 CODEC(ZSTD(1)),
    `written_rows` Int64 CODEC(ZSTD(1)),
    `written_bytes` Int64 CODEC(ZSTD(1)),
    `memory_usage_bytes` Int64 CODEC(ZSTD(1)),
    `os_cpu_virtual_time_us` Int64 CODEC(ZSTD(1)),
    `exception_code` Int64 CODEC(ZSTD(1)),
    `log_comment` String CODEC(ZSTD(1)),
    `vcpu_seconds` Float64 ALIAS os_cpu_virtual_time_us / 1000000,
    `memory_gb_seconds` Float64 ALIAS (toFloat64(memory_usage_bytes) * query_duration_ms) / 1000000000000
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(event_time)
ORDER BY (event_time, query_id)
TTL toDateTime(event_time) + toIntervalMonth(3)
SETTINGS index_granularity = 8192;

-- db/click_house/migrate/main/20250228143345_create_project_namespace_traversal_paths_table.rb
CREATE TABLE IF NOT EXISTS project_namespace_traversal_paths (
        id Int64 DEFAULT 0,
        traversal_path String DEFAULT '0/',
        version DateTime64(6, 'UTC') DEFAULT NOW(),
        deleted Boolean DEFAULT false
      )
      ENGINE=ReplacingMergeTree(version, deleted)
      PRIMARY KEY id
      SETTINGS index_granularity = 512;

-- db/click_house/main.sql
CREATE TABLE siphon_packages_packages_pg_pkey_ordered
(
    `id` Int64 CODEC(DoubleDelta, ZSTD(1)),
    `traversal_path` String DEFAULT '0/' CODEC(ZSTD(3)),
    `package_type` Int16,
    `_siphon_replicated_at` DateTime64(6, 'UTC') DEFAULT now64(6, 'UTC') CODEC(ZSTD(1)),
    `_siphon_deleted` Bool DEFAULT false CODEC(ZSTD(1))
)
ENGINE = ReplacingMergeTree(_siphon_replicated_at, _siphon_deleted)
PRIMARY KEY (id, package_type, traversal_path)
ORDER BY (id, package_type, traversal_path)
SETTINGS index_granularity = 1024;

-- db/click_house/migrate/main/20250121143229_create_ci_failed_pipelines_counts_by_namespace.rb
CREATE TABLE IF NOT EXISTS ci_failed_pipelines_counts_by_namespace
      (
        path String DEFAULT '0/',
        failed_date Date DEFAULT toDate(now64()),
        count UInt64 DEFAULT 0
      )
      ENGINE = SummingMergeTree()
      PARTITION BY toYear(failed_date)
      ORDER BY (path, failed_date);

-- db/click_house/main.sql
CREATE TABLE namespace_traversal_paths
(
    `id` Int64 DEFAULT 0,
    `traversal_path` String DEFAULT '0/',
    `version` DateTime64(6, 'UTC') DEFAULT now64(6, 'UTC'),
    `deleted` Bool DEFAULT false,
    PROJECTION by_traversal_path
    (
        SELECT *
        ORDER BY traversal_path
    )
)
ENGINE = ReplacingMergeTree(version, deleted)
PRIMARY KEY id
ORDER BY id
SETTINGS index_granularity = 512, deduplicate_merge_projection_mode = 'rebuild';
