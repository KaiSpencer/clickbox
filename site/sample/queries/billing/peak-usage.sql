SELECT account_id, peak
FROM usage_peaks
ORDER BY peak DESC
LIMIT {limit:UInt32}
