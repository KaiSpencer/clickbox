CREATE TABLE months (month Date, players AggregateFunction(uniqExact, UInt32), bets SimpleAggregateFunction(sum, UInt64)) ENGINE = AggregatingMergeTree ORDER BY month;
