-- case observation-page ordered
SELECT id, trace_id, model FROM observations FINAL
WHERE project_id = {project:String}
ORDER BY start_time DESC, id LIMIT {size:UInt32} OFFSET {offset:UInt32}

-- case observation-models ordered
SELECT model, count() AS calls FROM observations FINAL
WHERE project_id = 'demo' GROUP BY model ORDER BY calls DESC, model

-- case trace-cost ordered
SELECT trace_id, sum(cost) AS total_cost, sum(usage['input']) AS tokens
FROM observations FINAL WHERE project_id = 'demo'
GROUP BY trace_id ORDER BY trace_id

-- case observation-latency ordered
SELECT id, dateDiff('millisecond', start_time, end_time) AS latency_ms
FROM observations FINAL WHERE project_id = 'demo' ORDER BY id

-- case observation-tokens ordered
SELECT token_type, sum(usage[token_type]) AS tokens
FROM observations FINAL ARRAY JOIN mapKeys(usage) AS token_type
WHERE project_id = 'demo' GROUP BY token_type ORDER BY token_type

-- case observation-ranked ordered
SELECT trace_id, id, cost, row_number() OVER (PARTITION BY trace_id ORDER BY cost DESC, id) AS position
FROM observations FINAL WHERE project_id = 'demo' QUALIFY position = 1 ORDER BY trace_id
