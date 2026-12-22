SELECT user_id, action
FROM activity
WHERE workspace_id = {workspaceId:UInt64}
  AND action = {action:Enum('signup', 'purchase')}
  AND ({previous:Nullable(Enum8('signup' = 1, 'purchase' = 2))} IS NULL OR action != {previous:Nullable(Enum8('signup' = 1, 'purchase' = 2))})
  AND action IN {actions:Array(Enum('signup', 'purchase'))}
