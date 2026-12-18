CREATE TABLE events (
    id UInt64,
    workspace_id UInt64,
    name String
) ENGINE = MergeTree ORDER BY (workspace_id, id)
