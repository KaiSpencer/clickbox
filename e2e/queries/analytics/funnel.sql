SELECT user_id, windowFunnel(3600)(occurred_at,
    action = 'view', action = 'cart', action = 'purchase') AS step
FROM activity
WHERE workspace_id = {workspaceId:UInt64}
GROUP BY user_id
ORDER BY user_id
