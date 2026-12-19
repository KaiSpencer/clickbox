-- case grafana unordered
SELECT TraceId as traceID, ServiceName as serviceName, SpanName as operationName, Timestamp as startTime FROM traces

-- case attributes unordered
SELECT ResourceAttributes FROM traces

-- case host-attribute unordered
SELECT ResourceAttributes['host'] AS host FROM traces

-- case duration unordered
SELECT Duration / 1000000 AS ms FROM traces

-- case bucket unordered
SELECT toStartOfMinute(Timestamp) AS t, count() AS n FROM traces GROUP BY t
