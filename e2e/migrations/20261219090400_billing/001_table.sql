CREATE TABLE usage_events (
    account_id UInt64,
    consumer String,
    occurred_at DateTime('UTC'),
    units UInt32,
    unit_price Decimal(12, 4),
    billable Bool
) ENGINE = MergeTree ORDER BY (account_id, occurred_at)
