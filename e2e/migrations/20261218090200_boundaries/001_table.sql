CREATE TABLE boundaries (
    id UInt64,
    bucket UInt32,
    value String
) ENGINE = MergeTree ORDER BY id
