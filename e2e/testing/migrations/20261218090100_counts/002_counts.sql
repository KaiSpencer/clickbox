CREATE MATERIALIZED VIEW counts TO totals AS SELECT country, count() AS n FROM events GROUP BY country
