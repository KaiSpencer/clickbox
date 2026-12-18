SELECT id, name
FROM events
WHERE workspace_id = {workspaceId:UInt64}
ORDER BY id
