SELECT toDate(occurred_at) AS day, sum(units) AS total
FROM usage_events
WHERE account_id = {accountId:UInt64}
  AND day >= {start:Date} AND day < {end:Date}
GROUP BY day
ORDER BY day WITH FILL FROM {start:Date} TO {end:Date} STEP 1
