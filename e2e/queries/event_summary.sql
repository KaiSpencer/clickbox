WITH selected AS (
    SELECT id, name FROM events WHERE workspace_id = {workspaceId:UInt64}
)
SELECT upper(s.name) AS label, count() AS total, avg(b.bucket) AS mean, toInt64(s.id) AS signed_id
FROM selected AS s
INNER JOIN boundaries AS b ON s.id = b.id
GROUP BY s.name, s.id
