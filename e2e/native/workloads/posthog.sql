-- case session-person ordered
SELECT s.session_id, nullIf(JSONExtractString(p.props, 'email'), '') AS email
FROM sessions_raw s
LEFT JOIN (
    SELECT distinct_id, argMax(properties, version) AS props
    FROM people WHERE team_id = {team:UInt64}
    GROUP BY distinct_id HAVING argMax(is_deleted, version) = 0
) p ON s.distinct_id = p.distinct_id
WHERE s.team_id = {team:UInt64}
ORDER BY s.session_id

-- case session-duration ordered
SELECT session_id, dateDiff('second', min(started), max(ended)) AS seconds
FROM sessions_raw WHERE team_id = 1 GROUP BY session_id ORDER BY session_id

-- case session-entry ordered
SELECT session_id, nullIf(argMin(urls[1], started), '') AS entry_url,
       argMax(urls[-1], ended) AS exit_url
FROM sessions_raw WHERE team_id = 1 GROUP BY session_id ORDER BY session_id

-- case session-path ordered
SELECT session_id, path, step
FROM sessions_raw ARRAY JOIN urls AS path, arrayEnumerate(urls) AS step
WHERE team_id = 1 ORDER BY session_id, step

-- case session-cohort ordered
SELECT toStartOfHour(started) AS hour, uniqExact(distinct_id) AS visitors,
       countIf(has(urls, '/checkout')) AS converted
FROM sessions_raw WHERE team_id = 1 GROUP BY hour ORDER BY hour

-- case session-state ordered
WITH states AS (
    SELECT session_id, argMaxState(distinct_id, ended) AS last_person
    FROM sessions_raw WHERE team_id = 1 GROUP BY session_id
)
SELECT session_id, nullIf(argMaxMerge(last_person), 'null') AS person
FROM states GROUP BY session_id ORDER BY session_id
