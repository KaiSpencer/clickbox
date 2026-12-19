-- case qualify unordered
SELECT number, count() OVER (PARTITION BY number % 3) AS partition_count FROM numbers(10) QUALIFY partition_count = 4

-- case explode unordered
SELECT id, tag FROM events ARRAY JOIN tags AS tag

-- case sumif unordered
SELECT sumIf(amount,name = 'abc') AS revenue FROM events

-- case latest unordered
SELECT argMax(name,ts) AS latest FROM events

-- case rank unordered
SELECT row_number() OVER (ORDER BY id) AS r FROM events

-- case running unordered
SELECT sum(amount) OVER (ORDER BY id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS running FROM events

-- case uniq unordered
SELECT uniqExact(name) AS n FROM events

-- case quantile unordered
SELECT quantileTDigest(0.95)(id) AS p FROM events

-- case cte ordered
WITH e AS (SELECT id FROM events) SELECT id FROM e ORDER BY id

-- case scalar unordered
WITH 1 AS a SELECT id+a AS x FROM events

-- case ratio unordered
SELECT id / 0 AS ratio FROM events

-- case fill ordered
SELECT day,count() AS n FROM events GROUP BY day ORDER BY day WITH FILL

-- case groupall unordered
SELECT name,count() AS n FROM events GROUP BY ALL

-- case limitby ordered
SELECT id FROM events ORDER BY id LIMIT 1 BY name

-- case docArray unordered
SELECT s, arr, a FROM arrays_test ARRAY JOIN arr AS a

-- case docCombinator unordered
SELECT sumIf(volume, price > open) AS up FROM stock

-- case docWindow ordered
SELECT number, count() OVER (PARTITION BY number % 3) AS partition_count FROM numbers(10) QUALIFY partition_count = 4 ORDER BY number
