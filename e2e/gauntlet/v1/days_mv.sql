CREATE MATERIALIZED VIEW days_mv TO days AS SELECT day, count() AS bets FROM bets GROUP BY day;
