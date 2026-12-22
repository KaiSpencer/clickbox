CREATE MATERIALIZED VIEW days_mv TO days AS SELECT day, count() AS bets, sum(stake) AS `sum(stake)` FROM bets GROUP BY day;
