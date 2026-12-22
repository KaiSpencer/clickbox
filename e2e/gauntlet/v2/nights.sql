CREATE TABLE nights (day Date, bets UInt64) ENGINE = MergeTree PARTITION BY toYYYYMM(day) ORDER BY day;
