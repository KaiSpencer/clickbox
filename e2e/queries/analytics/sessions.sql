WITH gaps AS (
    SELECT user_id, occurred_at,
           lagInFrame(toNullable(occurred_at)) OVER (
               PARTITION BY user_id ORDER BY occurred_at
           ) AS previous
    FROM activity
    WHERE workspace_id = {workspaceId:UInt64}
)
SELECT user_id, countIf(previous IS NULL OR occurred_at > previous + INTERVAL 30 MINUTE) AS sessions
FROM gaps
GROUP BY user_id
ORDER BY user_id
