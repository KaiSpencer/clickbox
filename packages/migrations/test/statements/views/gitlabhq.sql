-- Source: https://github.com/gitlabhq/gitlabhq
-- Commit: d7b9a6176ab4e279465ba3ee09922cde2b74de47
-- Licence: MIT, see ../LICENSES.md

-- db/click_house/migrate/main/20250825103719_create_work_item_award_emoji_aggregation_mv.rb
CREATE TABLE IF NOT EXISTS work_item_award_emoji_trigger (
        work_item_id Int64,
        version DateTime64(6, 'UTC') DEFAULT now(),
        deleted Bool DEFAULT false
      )
      ENGINE = ReplacingMergeTree(version, deleted)
      PRIMARY KEY work_item_id;
CREATE TABLE IF NOT EXISTS work_item_award_emoji
      (
        work_item_id Int64,
        id Int64,
        name LowCardinality(String),
        user_id Int64,
        created_at DateTime64(6, 'UTC'),
        updated_at DateTime64(6, 'UTC'),
        version DateTime64(6, 'UTC') DEFAULT now(),
        deleted Bool DEFAULT FALSE
      )
      ENGINE = ReplacingMergeTree(version, deleted)
      PRIMARY KEY (work_item_id, id);
CREATE TABLE IF NOT EXISTS work_item_award_emoji_aggregations
      (
          work_item_id Int64,
          counts_by_emoji Map(LowCardinality(String), UInt32),
          user_ids_by_emoji Map(LowCardinality(String), String),
          version DateTime64(6, 'UTC') DEFAULT now(),
          deleted Bool DEFAULT false
      )
      ENGINE = ReplacingMergeTree(version, deleted)
      PRIMARY KEY work_item_id;
CREATE MATERIALIZED VIEW IF NOT EXISTS work_item_award_emoji_aggregations_mv
    TO work_item_award_emoji_aggregations AS
      WITH work_item_ids AS (
        SELECT work_item_id FROM work_item_award_emoji_trigger
      ),
      aggregation AS (
          SELECT
              work_item_id,
              mapFromArrays(
                  CAST(groupArray(name) AS Array(LowCardinality(String))),
                  groupArray(toUInt32(count))
              ) AS counts_by_emoji,
              mapFromArrays(
                  CAST(groupArray(name) AS Array(LowCardinality(String))),
                  CAST(
                      groupArray(concat('/', arrayStringConcat(user_ids, '/'), '/')) AS Array(String)
                  )
              ) AS user_ids_by_emoji,
              false AS deleted,
              NOW() AS version
          FROM
              (
                  SELECT
                      work_item_id,
                      name,
                      count(distinct user_id) AS count,
                      arraySort(groupUniqArray(user_id)) AS user_ids
                  FROM
                      (
                          SELECT
                              work_item_id,
                              id,
                              argMax(name, version) as name,
                              argMax(user_id, version) as user_id,
                              argMax(deleted, version) as deleted
                          FROM
                              work_item_award_emoji
                          WHERE
                              work_item_id IN (select work_item_id from work_item_ids)
                          GROUP BY
                              work_item_id,
                              id
                      ) work_item_award_emoji
                  WHERE
                      deleted = false
                  GROUP BY
                      work_item_id,
                      name
              )
          GROUP BY
              work_item_id
      )
      SELECT
          work_item_ids.work_item_id AS work_item_id,
          aggregation.counts_by_emoji AS counts_by_emoji,
          aggregation.user_ids_by_emoji AS user_ids_by_emoji
      FROM
          work_item_ids
          LEFT JOIN aggregation ON aggregation.work_item_id = work_item_ids.work_item_id;

-- db/click_house/migrate/main/20260507190916_drop_code_suggestion_events_daily_new.rb
CREATE TABLE ai_usage_events
(
    `user_id` UInt64,
    `event` UInt16,
    `timestamp` DateTime64(6, 'UTC'),
    `namespace_path` String DEFAULT '0/',
    `traversal_path` String DEFAULT '0/' CODEC(ZSTD(3)),
    `extras` String DEFAULT '{}'
)
ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMM(timestamp)
ORDER BY (traversal_path, event, timestamp, user_id)
SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS code_suggestion_events_daily_new
      (
          namespace_path String DEFAULT '0/',
          user_id UInt64 DEFAULT 0,
          date Date32 DEFAULT toDate(now64()),
          event UInt8 DEFAULT 0,
          language String DEFAULT '',
          suggestions_size_sum UInt32 DEFAULT 0,
          occurrences UInt64 DEFAULT 0
      )
      ENGINE = SummingMergeTree
      PARTITION BY toYear(date)
      ORDER BY (namespace_path, date, user_id, event, language)
      SETTINGS index_granularity = 64;
CREATE MATERIALIZED VIEW IF NOT EXISTS code_suggestion_events_daily_new_mv
      TO code_suggestion_events_daily_new
      AS SELECT
          namespace_path AS namespace_path,
          user_id AS user_id,
          toDate(timestamp) AS date,
          event AS event,
          toLowCardinality(JSONExtractString(extras, 'language')) AS language,
          JSONExtractUInt(extras, 'suggestion_size') AS suggestions_size_sum,
          1 AS occurrences
      FROM ai_usage_events
      WHERE event IN (1, 2, 3, 4, 5);

-- db/click_house/migrate/main/20231207173101_create_ci_used_minutes_mv.rb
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
CREATE TABLE ci_used_minutes
(
    `project_id` UInt64 DEFAULT 0,
    `status` LowCardinality(String) DEFAULT '',
    `runner_type` UInt8 DEFAULT 0,
    `finished_at_bucket` DateTime64(6, 'UTC') DEFAULT now64(6, 'UTC'),
    `count_builds` AggregateFunction(count),
    `total_duration` SimpleAggregateFunction(sum, Int64)
)
ENGINE = AggregatingMergeTree
ORDER BY (finished_at_bucket, project_id, status, runner_type)
SETTINGS index_granularity = 8192;
CREATE MATERIALIZED VIEW IF NOT EXISTS ci_used_minutes_mv
      TO ci_used_minutes
      AS
      SELECT
        project_id,
        status,
        runner_type,
        toStartOfInterval(finished_at, INTERVAL 1 day) AS finished_at_bucket,
        countState() AS count_builds,
        sumSimpleState(duration) AS total_duration
      FROM ci_finished_builds
      GROUP BY project_id, status, runner_type, finished_at_bucket;

-- db/click_house/migrate/main/20250808064130_create_hierarchy_audit_events_mv.rb
CREATE TABLE siphon_group_audit_events
(
    `id` Int64,
    `created_at` DateTime64(6, 'UTC'),
    `group_id` Int64,
    `author_id` Int64,
    `target_id` Int64,
    `event_name` String DEFAULT '',
    `details` String DEFAULT '',
    `ip_address` String DEFAULT '',
    `author_name` String DEFAULT '',
    `entity_path` String DEFAULT '',
    `target_details` String DEFAULT '',
    `target_type` String DEFAULT '',
    `_siphon_replicated_at` DateTime64(6, 'UTC') DEFAULT now64(6, 'UTC'),
    `_siphon_deleted` Bool DEFAULT false
)
ENGINE = ReplacingMergeTree(_siphon_replicated_at, _siphon_deleted)
PRIMARY KEY id
ORDER BY id
SETTINGS index_granularity = 8192;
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
CREATE TABLE hierarchy_audit_events
(
    `traversal_path` String,
    `id` Int64,
    `group_id` Int64,
    `author_id` Int64,
    `target_id` Int64,
    `event_name` String DEFAULT '',
    `details` String DEFAULT '',
    `ip_address` String DEFAULT '',
    `author_name` String DEFAULT '',
    `entity_path` String DEFAULT '',
    `target_details` String DEFAULT '',
    `target_type` String DEFAULT '',
    `created_at` DateTime64(6, 'UTC'),
    `version` DateTime64(6, 'UTC') DEFAULT now64(6, 'UTC'),
    `deleted` Bool DEFAULT false
)
ENGINE = ReplacingMergeTree(version, deleted)
PRIMARY KEY (traversal_path, id)
ORDER BY (traversal_path, id)
SETTINGS index_granularity = 8192;
CREATE MATERIALIZED VIEW IF NOT EXISTS hierarchy_audit_events_mv TO hierarchy_audit_events AS
      WITH cte AS
        (
            SELECT *
            FROM siphon_group_audit_events
        ),
        namespace_paths AS
        (
            SELECT * FROM (
              SELECT
                  id,
                  argMax(traversal_path, version) AS traversal_path,
                  argMax(deleted, version) AS deleted
              FROM namespace_traversal_paths
              WHERE id IN (
                  SELECT DISTINCT group_id
                  FROM cte
              )
              GROUP BY id
            ) WHERE deleted = false
        )
        SELECT
          multiIf(namespace_paths.traversal_path != '', namespace_paths.traversal_path, '0/') AS traversal_path,
          cte.id AS id,
          cte.group_id AS group_id,
          cte.author_id AS author_id,
          cte.target_id AS target_id,
          cte.event_name AS event_name,
          cte.details AS details,
          cte.ip_address AS ip_address,
          cte.author_name AS author_name,
          cte.entity_path AS entity_path,
          cte.target_details AS target_details,
          cte.target_type AS target_type,
          cte.created_at AS created_at,
          cte._siphon_replicated_at AS version,
          cte._siphon_deleted AS deleted
        FROM cte
        LEFT JOIN namespace_paths ON namespace_paths.id = cte.group_id;
