SELECT trace_id, max(duration_ms) AS slowest_ms
FROM spans
WHERE attributes['environment'] = {environment:String}
GROUP BY trace_id
HAVING slowest_ms >= {thresholdMs:UInt32}
ORDER BY slowest_ms DESC, trace_id
