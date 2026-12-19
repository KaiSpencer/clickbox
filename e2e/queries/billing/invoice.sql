SELECT sumIf(units * unit_price, billable) AS amount
FROM usage_events
WHERE account_id = {accountId:UInt64}
  AND occurred_at >= {start:Date}
  AND occurred_at < {end:Date}
