CREATE TABLE leaders (place UInt64, player UInt32, `naïve 🎲 name` String, total Decimal(76, 20), share Float64, run Array(UInt64)) ENGINE = MergeTree ORDER BY (place, player);
