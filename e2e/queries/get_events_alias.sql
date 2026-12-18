SELECT id, name AS label
FROM events
WHERE workspace_id = {workspaceId:UInt64}
ORDER BY id
