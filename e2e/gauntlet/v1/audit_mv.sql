CREATE MATERIALIZED VIEW audit_mv REFRESH EVERY 1 YEAR DEPENDS ON leaders_mv APPEND TO audit EMPTY AS
SELECT now64(3) AS at, count() AS leaders, groupBitXor(cityHash64(player, place)) AS digest FROM leaders;
