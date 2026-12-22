CREATE MATERIALIZED VIEW nights_mv TO nights AS SELECT day, count() AS bets FROM bets GROUP BY day;
