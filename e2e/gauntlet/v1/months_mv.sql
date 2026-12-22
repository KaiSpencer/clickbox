CREATE MATERIALIZED VIEW months_mv TO months AS
SELECT toStartOfMonth(hour) AS month, uniqExactMergeState(players) AS players, sum(bets) AS bets FROM hours GROUP BY month;
