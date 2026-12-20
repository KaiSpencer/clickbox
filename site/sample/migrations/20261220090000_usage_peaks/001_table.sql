CREATE TABLE usage_peaks (
    account_id UInt64,
    peak UInt32
) ENGINE = MergeTree ORDER BY account_id
