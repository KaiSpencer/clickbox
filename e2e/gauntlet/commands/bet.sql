INSERT INTO bets (id, player, at, stake, dice, `select`)
SELECT {id:UInt64}, {player:UInt32}, {at:DateTime64(9, 'Asia/Kathmandu')}, {stake:Decimal(76, 20)}, {dice:Array(Tuple(face UInt8, odds Decimal(38, 10)))}, {select:LowCardinality(String)}
