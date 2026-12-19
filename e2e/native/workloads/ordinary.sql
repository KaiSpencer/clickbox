-- case ping unordered
SELECT 1 AS x

-- case star unordered
SELECT * FROM events

-- case qualified unordered
SELECT id FROM default.events

-- case view ordered
SELECT id,name FROM recent ORDER BY id

-- case alias ordered
SELECT day,label FROM events ORDER BY id

-- case basic ordered
SELECT id,name FROM events ORDER BY id

-- case literal unordered
SELECT id FROM events WHERE id = 1

-- case first-event ordered
SELECT id FROM events ORDER BY id LIMIT 1

-- case distinct unordered
SELECT DISTINCT name FROM events

-- case above-id unordered
SELECT id FROM events WHERE id > {x:UInt64}

-- case like unordered
SELECT id FROM events WHERE name LIKE {x:String}

-- case nulls unordered
SELECT id FROM events WHERE opt IS NULL

-- case prewhere unordered
SELECT id FROM events PREWHERE id = 1

-- case final unordered
SELECT id FROM events FINAL

-- case union unordered
SELECT id FROM events UNION ALL SELECT id FROM events

-- case leftjoin ordered
SELECT e.id,s.name FROM events e LEFT JOIN sink s ON e.id=s.id ORDER BY e.id

-- case count unordered
SELECT count() AS n FROM events

-- case noalias unordered
SELECT count(*) FROM events

-- case quoted ordered
SELECT id AS `user.id` FROM events ORDER BY id

-- case system ordered
SELECT name FROM system.tables WHERE database = currentDatabase() ORDER BY name LIMIT 1
