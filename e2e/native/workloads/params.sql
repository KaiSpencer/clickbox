-- case big unordered
SELECT name FROM events WHERE id = {id:UInt64}

-- case array unordered
SELECT id FROM events WHERE id IN {ids:Array(UInt64)}

-- case bound ordered
SELECT id FROM events ORDER BY id LIMIT {n:UInt32}

-- case identifier unordered
SELECT {col:Identifier} FROM events

-- case decimal unordered
SELECT id FROM events WHERE amount = {x:Decimal(18,2)}

-- case nullable unordered
SELECT {x:Nullable(String)} AS x FROM events

-- case timestamp unordered
SELECT id FROM events WHERE ts = {x:DateTime64(9,'UTC')}

-- case escape unordered
SELECT {x:String} AS x FROM events

-- case nested unordered
SELECT {x:Array(Decimal(9,2))} AS x FROM events

-- case repeat unordered
SELECT id FROM events WHERE id >= {x:UInt64} AND id < {x:UInt64}
