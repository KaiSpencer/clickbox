SELECT 1 + (number % 10 = 0), intDiv(number, 3) % 500,
       toDateTime('2026-01-01', 'UTC') + number * 10,
       ['view', 'cart', 'purchase'][1 + number % 3]
FROM numbers({offset:UInt64}, {size:UInt64})
