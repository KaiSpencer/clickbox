SELECT name AS label, count(*) AS total
FROM events
WHERE workspace_id = {workspaceId:UInt64}
GROUP BY name
ORDER BY total DESC, label ASC
