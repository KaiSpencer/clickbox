INSERT INTO bets (id, player, at, stake, dice, mood, tags, moons.name, moons.craters, wallet, raw, anything, whatever, payload, spot, seat)
SELECT
    number AS id,
    number % 20,
    toDateTime64('2024-02-28 18:14:59.123456789', 9, 'UTC') + toIntervalMinute(number * 37),
    toDecimal256(number, 20) / 7,
    arrayMap(i -> (toUInt8((number + i) % 20 + 1), toDecimal128(i, 10) / 3), range(1 + number % 4)),
    [-128, 0, 127][number % 3 + 1],
    map('k' || toString(number % 5), [NULL, 'v''']),
    ['Io', 'Europa'],
    [[1, 2], []],
    bitNot(toUInt256(number)),
    repeat('x', number % 9),
    multiIf(
        number % 3 = 0, 'text'::Variant(String, UInt64, Array(Float64)),
        number % 3 = 1, number::Variant(String, UInt64, Array(Float64)),
        [1.5, 2.5]::Variant(String, UInt64, Array(Float64))
    ),
    if(number % 2 = 0, toDate('2024-01-01')::Dynamic, 'dyn'::Dynamic),
    concat('{"a":{"b":', toString(number), '},"c":["x",null]}')::JSON,
    (number, -number),
    number % 100
FROM numbers({from:UInt64}, {count:UInt64})
