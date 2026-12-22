-- Source: https://github.com/ClickHouse/ClickHouse
-- Commit: dc7b7ccd6a3ac500025d5c736f2c69bbc9a4ec92
-- Licence: Apache-2.0, see ../LICENSES.md

-- tests/queries/0_stateless/03710_pr_insert_into_mv_with_join.sql
CREATE TABLE n1 (key UInt64, value String) ENGINE = MergeTree ORDER BY key SETTINGS index_granularity=1;
CREATE TABLE n2 (key UInt64, value Int64) ENGINE = MergeTree ORDER BY key SETTINGS index_granularity=1;
CREATE TABLE n1_n2_join (k UInt64, v1 String, v2 Int64) ENGINE = MergeTree ORDER BY k;
CREATE MATERIALIZED VIEW mv TO n1_n2_join
AS SELECT n1.key as k, n1.value as v1, n2.value as v2 from n1 JOIN n2 ON n1.key = n2.key ORDER BY n1.key;

-- tests/queries/0_stateless/03230_show_create_query_identifier_quoting_style.sql
CREATE TABLE uk_price_paid
(
    Table String,
    Engine String,
    price UInt32,
    date Date,
    postcode1 LowCardinality(String),
    postcode2 LowCardinality(String),
    type Enum('terraced' = 1, 'semi-detached' = 2, 'detached' = 3, 'flat' = 4, 'other' = 0),
    is_new UInt8,
    duration Enum('freehold' = 1, 'leasehold' = 2, 'unknown' = 0),
    addr1 String,
    addr2 String,
    street LowCardinality(String),
    locality LowCardinality(String),
    town LowCardinality(String),
    district LowCardinality(String),
    county LowCardinality(String),
    INDEX county_index county TYPE set(10) GRANULARITY 1,
    PROJECTION town_date_projection
    (
        SELECT
            town,
            date,
            price
        ORDER BY
            town,
            date
    ),
    PROJECTION handy_aggs_projection
    (
        SELECT
            avg(price),
            max(price),
            sum(price)
        GROUP BY town
    )
)
ENGINE = MergeTree
ORDER BY (postcode1, postcode2, date);
CREATE TABLE uk_prices_aggs_dest (
    month Date,
    min_price SimpleAggregateFunction(min, UInt32),
    max_price SimpleAggregateFunction(max, UInt32),
    volume AggregateFunction(count, UInt32),
    avg_price AggregateFunction(avg, UInt32)
)
ENGINE = AggregatingMergeTree
PRIMARY KEY month;
CREATE MATERIALIZED VIEW uk_prices_aggs_view
TO uk_prices_aggs_dest
AS
    WITH
        toStartOfMonth(date) AS month
    SELECT
        month,
        minSimpleState(price) AS min_price,
        maxSimpleState(price) AS max_price,
        countState(price) AS volume,
        avgState(price) AS avg_price
    FROM uk_price_paid
    GROUP BY month;

-- tests/queries/0_stateless/03357_analyzer_insert_view.sql
CREATE TABLE input (json_message String) ENGINE = MergeTree ORDER BY json_message;
CREATE TABLE deduplicate
(
    `id` UInt64
)
ENGINE = MergeTree
ORDER BY (id);
CREATE MATERIALIZED VIEW deduplicate_mv TO deduplicate
AS
WITH event AS
    (
        SELECT
            JSONExtract(json_message, 'id', 'Nullable(UInt64)') AS id
        FROM input
        WHERE (id IS NOT NULL)
    )
SELECT DISTINCT *
FROM event
WHERE id NOT IN
(
    SELECT id
    FROM deduplicate
    WHERE id IN
    (
        SELECT id
        FROM event
    )
);

-- tests/queries/0_stateless/03033_scalars_context_data_race.sql
CREATE TABLE test
(
    `address` FixedString(20),
    `deployer` FixedString(20),
    `block_number` UInt256,
    `block_hash` FixedString(32),
    `block_timestamp` DateTime('UTC'),
    `insertion_time` DateTime('UTC')
)
ENGINE = MergeTree
ORDER BY address
SETTINGS index_granularity = 8192;
CREATE TABLE dst
(
    `block_timestamp` AggregateFunction(max, Nullable(DateTime('UTC'))),
    `block_hash` AggregateFunction(argMax, Nullable(FixedString(32)), DateTime('UTC')),
    `block_number` AggregateFunction(argMax, Nullable(UInt256), DateTime('UTC')),
    `deployer` AggregateFunction(argMax, Nullable(FixedString(20)), DateTime('UTC')),
    `address` FixedString(20),
    `name` AggregateFunction(argMax, Nullable(String), DateTime('UTC')),
    `symbol` AggregateFunction(argMax, Nullable(String), DateTime('UTC')),
    `decimals` AggregateFunction(argMax, Nullable(UInt8), DateTime('UTC')),
    `is_proxy` AggregateFunction(argMax, Nullable(Bool), DateTime('UTC')),
    `blacklist_flags` AggregateFunction(argMax, Array(Nullable(String)), DateTime('UTC')),
    `whitelist_flags` AggregateFunction(argMax, Array(Nullable(String)), DateTime('UTC')),
    `detected_standards` AggregateFunction(argMax, Array(Nullable(String)), DateTime('UTC')),
    `amended_type` AggregateFunction(argMax, Nullable(String), DateTime('UTC')),
    `comment` AggregateFunction(argMax, Nullable(String), DateTime('UTC')),
    `_sources` AggregateFunction(groupUniqArray, String),
    `_updated_at` AggregateFunction(max, DateTime('UTC')),
    `_active` AggregateFunction(argMax, Bool, DateTime('UTC'))
)
ENGINE = MergeTree
ORDER BY address
SETTINGS index_granularity = 8192;
CREATE MATERIALIZED VIEW view TO dst
(
    `block_timestamp` AggregateFunction(max, Nullable(DateTime('UTC'))),
    `block_hash` AggregateFunction(argMax, Nullable(FixedString(32)), DateTime('UTC')),
    `block_number` AggregateFunction(argMax, Nullable(UInt256), DateTime('UTC')),
    `deployer` AggregateFunction(argMax, Nullable(FixedString(20)), DateTime('UTC')),
    `address` FixedString(20),
    `name` AggregateFunction(argMax, Nullable(String), DateTime('UTC')),
    `symbol` AggregateFunction(argMax, Nullable(String), DateTime('UTC')),
    `decimals` AggregateFunction(argMax, Nullable(UInt8), DateTime('UTC')),
    `is_proxy` AggregateFunction(argMax, Nullable(Bool), DateTime('UTC')),
    `blacklist_flags` AggregateFunction(argMax, Array(Nullable(String)), DateTime('UTC')),
    `whitelist_flags` AggregateFunction(argMax, Array(Nullable(String)), DateTime('UTC')),
    `detected_standards` AggregateFunction(argMax, Array(Nullable(String)), DateTime('UTC')),
    `amended_type` AggregateFunction(argMax, Nullable(String), DateTime('UTC')),
    `comment` AggregateFunction(argMax, Nullable(String), DateTime('UTC')),
    `_sources` AggregateFunction(groupUniqArray, String),
    `_updated_at` AggregateFunction(max, DateTime('UTC')),
    `_active` AggregateFunction(argMax, Bool, DateTime('UTC'))
) AS
(WITH (
        SELECT toDateTime('1970-01-01 00:00:00')
    ) AS default_timestamp
SELECT
    maxState(CAST(block_timestamp, 'Nullable(DateTime(\'UTC\'))')) AS block_timestamp,
    argMaxState(CAST(block_hash, 'Nullable(FixedString(32))'), insertion_time) AS block_hash,
    argMaxState(CAST(block_number, 'Nullable(UInt256)'), insertion_time) AS block_number,
    argMaxState(CAST(deployer, 'Nullable(FixedString(20))'), insertion_time) AS deployer,
    address,
    argMaxState(CAST(NULL, 'Nullable(String)'), CAST(default_timestamp, 'DateTime(\'UTC\')')) AS name,
    argMaxState(CAST(NULL, 'Nullable(String)'), CAST(default_timestamp, 'DateTime(\'UTC\')')) AS symbol,
    argMaxState(CAST(NULL, 'Nullable(UInt8)'), CAST(default_timestamp, 'DateTime(\'UTC\')')) AS decimals,
    argMaxState(CAST(true, 'Nullable(Boolean)'), insertion_time) AS is_proxy,
    argMaxState(CAST('[]', 'Array(Nullable(String))'), CAST(default_timestamp, 'DateTime(\'UTC\')')) AS blacklist_flags,
    argMaxState(CAST('[]', 'Array(Nullable(String))'), CAST(default_timestamp, 'DateTime(\'UTC\')')) AS whitelist_flags,
    argMaxState(CAST('[]', 'Array(Nullable(String))'), CAST(default_timestamp, 'DateTime(\'UTC\')')) AS detected_standards,
    argMaxState(CAST(NULL, 'Nullable(String)'), CAST(default_timestamp, 'DateTime(\'UTC\')')) AS amended_type,
    argMaxState(CAST(NULL, 'Nullable(String)'), CAST(default_timestamp, 'DateTime(\'UTC\')')) AS comment,
    groupUniqArrayState('tokens_proxy_deployments') AS _sources,
    maxState(insertion_time) AS _updated_at,
    argMaxState(true, CAST(default_timestamp, 'DateTime(\'UTC\')')) AS _active
FROM test
WHERE insertion_time > toDateTime('2024-03-14 11:38:09')
GROUP BY address);

-- tests/queries/0_stateless/03161_create_table_as_mv.sql
CREATE TABLE base_table (date DateTime, id String, cost Float64) ENGINE = MergeTree() ORDER BY date;
CREATE TABLE target_table (id String, total AggregateFunction(sum, Float64)) ENGINE = MergeTree() ORDER BY id;
CREATE MATERIALIZED VIEW mv_from_base_to_target TO target_table AS Select id, sumState(cost) AS total FROM base_table GROUP BY id;

-- tests/queries/0_stateless/03735_async_insert_mergetree.sql
create table src_table
(
    id   UInt32,
    name String
)
engine = MergeTree
order by id
SETTINGS non_replicated_deduplication_window = 10000;
create table dst_1_0
(
    id      UInt32,
    name    String
)
engine = MergeTree
order by id
SETTINGS non_replicated_deduplication_window = 10000;
create materialized view mv_1_0
TO dst_1_0
as select * from src_table where id % 2 = 0;
