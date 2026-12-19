SELECT service, quantilesExact(0.5, 0.95)(duration_ms) AS latency_ms
FROM spans
WHERE attributes['environment'] = {environment:String}
GROUP BY service
ORDER BY service
