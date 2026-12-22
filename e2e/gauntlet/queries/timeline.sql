SELECT
    hour,
    finalizeAggregation(uniqExactMergeState(h.players)) AS gamblers,
    arrayMap(q -> round(q, 3), quantilesTDigestMerge(0.5, 0.99)(h.odds)) AS odds,
    sumMapMerge(h.faces) AS faces,
    windowFunnelMerge(3600)(h.streak) AS streak,
    argMaxMerge(h.latest) AS latest,
    sum(sum(h.bets)) OVER (ORDER BY hour ASC RANGE BETWEEN 86400 PRECEDING AND CURRENT ROW) AS day_bets
FROM hours AS h
WHERE hour < {until:DateTime('UTC')}
GROUP BY hour
ORDER BY hour ASC WITH FILL STEP toIntervalHour(1) INTERPOLATE (day_bets)
LIMIT {n:UInt32}
