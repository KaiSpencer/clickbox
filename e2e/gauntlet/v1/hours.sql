CREATE TABLE hours
(
    hour DateTime('UTC'),
    `group` LowCardinality(Nullable(String)),
    bets SimpleAggregateFunction(sum, UInt64),
    biggest SimpleAggregateFunction(max, Decimal(76, 20)),
    players AggregateFunction(uniqExact, UInt32),
    odds AggregateFunction(quantilesTDigest(0.5, 0.99), Float64),
    faces AggregateFunction(sumMap, Array(UInt8), Array(UInt64)),
    streak AggregateFunction(windowFunnel(3600), DateTime('UTC'), UInt8, UInt8, UInt8),
    latest AggregateFunction(argMax, Tuple(String, Array(UInt8)), Tuple(DateTime64(9, 'Asia/Kathmandu'), UInt64))
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(hour)
ORDER BY (hour, `group`)
SETTINGS allow_nullable_key = 1;
