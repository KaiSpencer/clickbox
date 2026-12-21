SELECT 1 + number % 3, toString(number % 100),
       toDateTime('2026-01-01', 'UTC') + number * 3,
       number % 20, toDecimal64('0.0025', 4), number % 5 != 0
FROM numbers({offset:UInt64}, {size:UInt64})
