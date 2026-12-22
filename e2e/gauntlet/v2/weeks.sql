CREATE TABLE weeks (day Date, moods AggregateFunction(sumMap, Map(String, UInt64)), top AggregateFunction(argMax, UInt64, Tuple(Decimal(76, 20), UInt64))) ENGINE = AggregatingMergeTree ORDER BY day;
