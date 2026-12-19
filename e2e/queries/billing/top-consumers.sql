SELECT consumer, sum(units) AS total, dense_rank() OVER (ORDER BY total DESC) AS position
FROM usage_events
WHERE account_id = {accountId:UInt64}
GROUP BY consumer
ORDER BY position, consumer
LIMIT {limit:UInt32}
