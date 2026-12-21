INSERT INTO totals SELECT country, count() AS n FROM events WHERE id >= {from:UInt64} AND id < {to:UInt64} GROUP BY country
