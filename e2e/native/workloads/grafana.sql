-- case dashboard-logs ordered
SELECT Timestamp AS "timestamp", Body AS "body", SeverityText AS "level"
FROM otel_logs WHERE ServiceName IN ('clickhouse-exporter', 'api')
ORDER BY Timestamp DESC LIMIT 1000

-- case dashboard-time-series ordered
SELECT toStartOfInterval(Timestamp, INTERVAL 5 MINUTE) AS "time",
       ServiceName AS series, sum(Duration) AS total
FROM traces WHERE Timestamp >= toDateTime('2024-01-01')
GROUP BY time, series ORDER BY time, series

-- case dashboard-trace ordered
SELECT TraceId AS traceID, SpanName AS operationName, Duration / 1e6 AS duration
FROM traces WHERE ResourceAttributes['host'] = 'api' ORDER BY Timestamp, TraceId

-- case dashboard-table ordered
SELECT ServiceName AS service, SpanName AS operation, count(*) AS requests
FROM traces WHERE SpanName IS NOT NULL
GROUP BY service, operation ORDER BY requests DESC, service, operation LIMIT 1000

-- case dashboard-labels ordered
SELECT DISTINCT arrayJoin(mapKeys(ResourceAttributes)) AS label FROM traces ORDER BY label

-- case dashboard-histogram ordered
SELECT intDiv(Duration, 10) * 10 AS bucket, count() AS frequency
FROM traces GROUP BY bucket ORDER BY bucket
