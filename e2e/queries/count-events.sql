SELECT count() AS total
FROM events
WHERE workspace_id = {workspaceId:UInt64}
