CREATE MATERIALIZED VIEW usage_peaks_mv TO usage_peaks AS
SELECT account_id, max(units) AS peak
FROM usage_events
GROUP BY account_id
