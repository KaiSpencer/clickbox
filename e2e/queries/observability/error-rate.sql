SELECT service, countIf(attributes['status'] = 'error') / nullIf(count(), 0) AS error_rate
FROM spans
WHERE attributes['environment'] = {environment:String}
GROUP BY service
ORDER BY service
