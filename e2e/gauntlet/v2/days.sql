CREATE TABLE days (day Date, bets UInt64, `sum(stake)` Decimal(76, 20)) ENGINE = MergeTree ORDER BY day;
