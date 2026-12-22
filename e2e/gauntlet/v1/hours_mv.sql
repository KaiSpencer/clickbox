CREATE MATERIALIZED VIEW hours_mv TO hours AS
WITH
    6 AS sides,
    (x -> (x % sides) + 1) AS wrap,
    vip AS (SELECT id, argMax(`group`, version) AS `group` FROM players GROUP BY id HAVING argMax(deleted, version) = 0)
SELECT
    toStartOfHour(toTimeZone(b.at, 'UTC')) AS hour,
    v.`group` AS `group`,
    count() AS bets,
    max(b.stake) AS biggest,
    uniqExactState(b.player) AS players,
    quantilesTDigestState(0.5, 0.99)(toFloat64(arraySum(arrayMap(d -> d.odds, b.dice)))) AS odds,
    sumMapState(arrayMap(d -> d.face, b.dice), arrayMap(d -> toUInt64(wrap(d.face)), b.dice)) AS faces,
    windowFunnelState(3600)(toDateTime(b.at, 'UTC'), b.mood = 'it''s fine', b.mood = '🤑', b.mood = 'bust') AS streak,
    argMaxState((toString(b.`select`), arrayMap(d -> d.face, b.dice)), (b.at, b.id)) AS latest
FROM bets AS b
LEFT JOIN vip AS v ON v.id = b.player
GROUP BY hour, `group`;
