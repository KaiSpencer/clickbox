-- case ipv4 unordered
SELECT ip FROM misc

-- case ip6 unordered
SELECT ip6 FROM misc

-- case token unordered
SELECT token FROM misc

-- case huge unordered
SELECT huge FROM misc

-- case state unordered
SELECT state FROM misc

-- case obj unordered
SELECT obj FROM misc

-- case dynamic unordered
SELECT dyn FROM misc

-- case variant unordered
SELECT v FROM misc

-- case nums unordered
SELECT nums FROM misc

-- case nestk unordered
SELECT nest.k FROM misc

-- case point unordered
SELECT pt FROM misc

-- case complex ordered
SELECT id,ts,amount,tags,props,pair,opt FROM events ORDER BY id

-- case field ordered
SELECT pair.a FROM events ORDER BY id

-- case jsonpath unordered
SELECT obj.user FROM misc

-- case negative ordered
SELECT amount FROM events ORDER BY id

-- case ip-as-text unordered
SELECT toString(ip) AS ip_text FROM misc

-- case mapkeys unordered
SELECT mapKeys(props) AS keys FROM events

-- case literal-text ordered
SELECT number, if(number = 0, '1.2000', '2024-01-01T00:00:00Z') AS text
FROM numbers(2) ORDER BY number DESC

-- case nullable-wide unordered
SELECT [toNullable(toInt128(-1)), NULL] AS values

-- case unsigned-boundary unordered
SELECT toUInt256('115792089237316195423570985008687907853269984665640564039457584007913129639935') AS maximum

-- case fixed-padding unordered
SELECT toFixedString('ab', 4) AS padded

-- case empty-contract ordered
SELECT id, opt FROM events WHERE 0 ORDER BY id

-- case populated-opaque ordered
SELECT number,
       if(number=0, '{"user":"amy","meta":{"role":"admin"}}', '{"user":"bob"}')::JSON AS obj,
       if(number=0, toUInt64(42)::Dynamic, 'hello'::Dynamic) AS dyn,
       if(number=0, toUInt64(42)::Variant(String,UInt64), 'hello'::Variant(String,UInt64)) AS v
FROM numbers(2) ORDER BY number

-- case binary-fixed unordered
SELECT unhex('ff00')::FixedString(2) AS bytes

-- case nested-pairs unordered
SELECT nest.k, nest.n FROM misc
