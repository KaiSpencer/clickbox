-- Source: https://github.com/ClickHouse/ClickHouse
-- Commit: dc7b7ccd6a3ac500025d5c736f2c69bbc9a4ec92
-- Licence: Apache-2.0, see LICENSES.md

-- tests/queries/0_stateless/03359_ub_merging_aggregated_transform.sql
CREATE TABLE t_having
(
  c0 Int32,
  c1 UInt64
)
ENGINE = MergeTree
ORDER BY c0
SETTINGS index_granularity = 18398, min_bytes_for_wide_part = 985217954, ratio_of_defaults_for_sparse_serialization = 0.5019329786300659, replace_long_file_name_to_hash = true, max_file_name_length = 0, min_bytes_for_full_part_storage = 536870912, compact_parts_max_bytes_to_buffer = 3894513, compact_parts_max_granules_to_buffer = 216, compact_parts_merge_max_bytes_to_prefetch_part = 27835806, merge_max_block_size = 17883, old_parts_lifetime = 196., prefer_fetch_merged_part_size_threshold = 10737418240, vertical_merge_algorithm_min_rows_to_activate = 1, vertical_merge_algorithm_min_columns_to_activate = 100, min_merge_bytes_to_use_direct_io = 6973717094, index_granularity_bytes = 26319752, use_const_adaptive_granularity = true, enable_index_granularity_compression = true, concurrent_part_removal_threshold = 31, allow_vertical_merges_from_compact_to_wide_parts = true, enable_block_number_column = false, enable_block_offset_column = false, cache_populated_by_fetch = false, marks_compress_block_size = 64286, primary_key_compress_block_size = 40716, use_primary_key_cache = false, prewarm_primary_key_cache = true, prewarm_mark_cache = false;

-- tests/queries/0_stateless/03270_fix_column_modifier_write_order.sql
create table t1 (d Datetime, c0 Int TTL d + INTERVAL 1 MONTH SETTINGS (max_compress_block_size = 1), c2 Int STATISTICS(Uniq) SETTINGS (max_compress_block_size = 1)) Engine = MergeTree() ORDER BY ();

-- tests/queries/0_stateless/03997_map_subcolumns_key_types.sql
create table t
(
    id UInt64,
    m_uint Map(UInt64, String),
    m_int Map(Int32, String),
    m_date Map(Date, UInt64),
    m_uuid Map(UUID, UInt64),
    m_ipv4 Map(IPv4, UInt64),
    m_fs Map(FixedString(3), UInt64),
    m_lc Map(LowCardinality(String), UInt64)
)
engine = MergeTree order by id
settings
    map_serialization_version = 'with_buckets',
    map_serialization_version_for_zero_level_parts = 'with_buckets',
    max_buckets_in_map = 4,
    map_buckets_strategy = 'constant',
    map_buckets_coefficient = 1.0,
    map_buckets_min_avg_size = 0,
    min_bytes_for_wide_part = 1,
    min_rows_for_wide_part = 1,
    serialization_info_version = 'with_types';

-- tests/queries/0_stateless/03519_ttl_extended_data_types.sql
CREATE TABLE ttl_03519_6 (key UInt8, date DateTime64(0, 'UTC'), value UInt64) ENGINE=MergeTree ORDER BY (key, date) TTL date + INTERVAL 1 DAY GROUP BY key SET value = sum(value);

-- tests/queries/0_stateless/03001_consider_lwd_when_merge.sql
CREATE TABLE lwd_merge (id UInt64 CODEC(NONE))
    ENGINE = MergeTree ORDER BY id
SETTINGS index_granularity = 8192, max_bytes_to_merge_at_min_space_in_pool = 80000, max_bytes_to_merge_at_max_space_in_pool = 80000, exclude_deleted_rows_for_part_size_in_merge = 0;

-- tests/queries/0_stateless/03460_basic_projection_index.sql
CREATE TABLE t_gran
(
    id UInt64,
    region String,
    PROJECTION region_proj INDEX region TYPE basic
)
ENGINE = MergeTree
ORDER BY id
SETTINGS
    index_granularity = 16, min_bytes_for_wide_part = 0,
    min_bytes_for_full_part_storage = 0, enable_vertical_merge_algorithm = 0;

-- tests/queries/0_stateless/03912_set_index_dynamic_type.sql
CREATE TABLE t_set_index_dynamic (k Float32, v Dynamic(max_types = 2), INDEX i v TYPE set(100) GRANULARITY 2) ENGINE = MergeTree ORDER BY k SETTINGS index_granularity = 8192, index_granularity_bytes = 1000000000, min_index_granularity_bytes = 0, add_minmax_index_for_numeric_columns = 0;

-- tests/queries/0_stateless/03636_empty_projection_block.sql
CREATE TABLE post_state
(
    `ts` DateTime,
    `id` Int64,
    `state` Nullable(UInt8) TTL ts + INTERVAL 1 MONTH,
    PROJECTION p_digest_posts_state
    (
        SELECT
            id,
            argMax(state, ts) AS state
        GROUP BY id
    )
)
ENGINE = MergeTree()
ORDER BY id
TTL ts + toIntervalSecond(0) WHERE state IS NULL
SETTINGS index_granularity = 8192, deduplicate_merge_projection_mode='rebuild';

-- tests/queries/0_stateless/03753_merge_selector_amm.sql
create table mt (a UInt64, b UInt64) engine=MergeTree order by a
settings
    merge_selector_enable_heuristic_to_lower_max_parts_to_merge_at_once=1,
    max_parts_to_merge_at_once=10,
    parts_to_throw_insert=50;

-- tests/queries/0_stateless/03093_bug_gcd_codec.sql
CREATE TABLE test_gcd2(test_col UInt32 CODEC(GCD, LZ4))
ENGINE = MergeTree
ORDER BY tuple()
SETTINGS index_granularity = 8192, index_granularity_bytes = 1024, min_bytes_for_wide_part = 0, max_compress_block_size = 1024, min_compress_block_size = 1024;

-- tests/queries/0_stateless/03622_distributed_index_analysis_additional_table_filters.sql
create table test_1m (key Int, value Int) engine=MergeTree() order by key settings merge_selector_base = 1000, index_granularity=8192, min_bytes_for_wide_part=1e9, index_granularity_bytes=10e6, distributed_index_analysis_min_parts_to_activate=0, distributed_index_analysis_min_indexes_bytes_to_activate=0;

-- tests/queries/0_stateless/03100_lwu_10_apply_on_merges.sql
CREATE TABLE t_lwu_merges (id UInt64, u UInt64, s String)
ENGINE = MergeTree()
ORDER BY id PARTITION BY id % 2
SETTINGS
    enable_block_number_column = 1,
    enable_block_offset_column = 1,
    apply_patches_on_merge = 1,
    shared_merge_tree_disable_merges_and_mutations_assignment = 1,
    max_replicated_mutations_in_queue = 0;
