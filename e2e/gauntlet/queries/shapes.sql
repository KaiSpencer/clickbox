SELECT
    * EXCEPT (at) REPLACE (hex(nonce) AS nonce) APPLY (x -> x), at, `pips²`, luck, variantType(anything) AS kind, dynamicType(whatever) AS kind2, payload.a.b::UInt64 AS b, moon, crater
FROM bets SAMPLE 1
ARRAY JOIN moons.name AS moon, moons.craters AS crater
WHERE id < {below:UInt64}
ORDER BY id, moon DESC
