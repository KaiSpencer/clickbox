-- The header comment holds a decoy {decoy:UInt64} and a quote ' that never closes
WITH RECURSIVE
    dice_tower AS (
        SELECT 1 AS depth, toUInt64(1) AS f
        UNION ALL
        SELECT depth + 1, f * (depth + 1) FROM dice_tower WHERE depth < {depth:UInt8}
    ),
    (SELECT arraySort(groupArray(f)) FROM dice_tower) AS floors,
    (x, y) -> if(y = 0, NULL, x / y) AS ratio
SELECT
    b.player AS player,
    any(p.`naïve 🎲 name`) AS `naïve 🎲 name`,
    p.`group` AS `group`,
    count() AS `count()`,
    sum(b.stake) AS total,
    ratio(countIf(b.mood = '🤑'), countIf(b.mood = 'bust')) AS luck,
    arrayMap((f, i) -> (f, i), floors, arrayEnumerate(floors)) AS tower,
    sumMap(map(toString(b.mood), toUInt64(1))) AS moods,
    quantilesExactWeighted(0.1, 0.9)(b.pips, 1) AS spread,
    topK(3)(b.`select`) AS words,
    argMax((b.id, b.dice[1].odds), b.at) AS newest,
    max(b.wallet) AS richest,
    max(b.seat) AS seat,
    '{not:UInt8} -- a parameter /* or a comment */' AS decoy,
    lagInFrame(sum(b.stake), 1, toDecimal256(0, 20)) OVER (PARTITION BY grouping(p.`group`) ORDER BY sum(b.stake) ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS previous,
    grouping(p.`group`) AS rolled
FROM bets AS b
LEFT JOIN (SELECT * FROM players FINAL) AS p ON p.id = b.player
PREWHERE b.day >= {since:Date}
WHERE b.player IN {players:Array(UInt32)} AND hasAny(mapKeys(b.tags), {tags:Array(String)})
GROUP BY GROUPING SETS ((b.player, p.`group`), (b.player), ())
HAVING total >= {floor:Decimal(76, 20)}
QUALIFY row_number() OVER (PARTITION BY rolled ORDER BY total DESC) <= {top:UInt8}
ORDER BY rolled, total DESC, player
LIMIT 5 BY rolled
