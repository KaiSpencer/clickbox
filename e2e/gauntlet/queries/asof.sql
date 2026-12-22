SELECT * FROM (
    (SELECT a.id AS id, b.id AS previous, a.at - b.at AS gap FROM bets AS a ASOF LEFT JOIN bets AS b ON a.player = b.player AND a.at > b.at WHERE a.id <= {id:UInt64})
    EXCEPT
    (SELECT id, id, toDecimal64(0, 9) FROM bets WHERE 0)
)
ORDER BY previous
LIMIT 1 WITH TIES
