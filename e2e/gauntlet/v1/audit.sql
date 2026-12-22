CREATE TABLE audit (at DateTime64(3), leaders UInt64, digest UInt64) ENGINE = MergeTree ORDER BY at TTL toDateTime(at) + INTERVAL 10 YEAR;
