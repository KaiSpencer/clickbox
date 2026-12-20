SELECT occurred_at, consumer, units
FROM usage_events
WHERE account_id = {accountId:UInt64}
ORDER BY occurred_at DESC
LIMIT {limit:UInt32}
