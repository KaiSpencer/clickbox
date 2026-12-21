DROP VIEW counts;
CREATE MATERIALIZED VIEW counts TO totals AS
SELECT country, sum(id) AS n FROM events GROUP BY country;
