CREATE MATERIALIZED VIEW leaders_mv REFRESH EVERY 1 YEAR OFFSET 2 MONTH RANDOMIZE FOR 1 HOUR SETTINGS refresh_retries = 3 TO leaders EMPTY AS
SELECT
    dense_rank() OVER w AS place,
    player,
    any(p.`naïve 🎲 name`) AS `naïve 🎲 name`,
    sum(stake) AS total,
    toFloat64(total) / sum(toFloat64(sum(stake))) OVER () AS share,
    arraySort(groupArray(b.id)) AS run,
    arraySort(groupUniqArray(b.`select`)) AS words
FROM bets AS b
INNER JOIN (SELECT * FROM players FINAL) AS p ON p.id = b.player
GROUP BY player
WINDOW w AS (ORDER BY sum(stake) DESC)
QUALIFY place <= 10;
