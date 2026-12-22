SELECT id, name, {status:Enum('sent', 'failed', 'delivered')} AS wanted
FROM events
WHERE workspace_id = {workspaceId:UInt64}
  AND name = {status:Enum('sent', 'failed', 'delivered')}
  AND ({previous:Nullable(Enum8('failed' = 1, 'sent' = 2))} IS NULL OR name != {previous:Nullable(Enum8('failed' = 1, 'sent' = 2))})
  AND name IN {statuses:Array(Enum('failed', 'sent'))}
ORDER BY id
