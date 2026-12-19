CREATE TABLE activity (
    workspace_id UInt64,
    user_id UInt64,
    occurred_at DateTime('UTC'),
    action LowCardinality(String)
) ENGINE = MergeTree ORDER BY (workspace_id, user_id, occurred_at)
