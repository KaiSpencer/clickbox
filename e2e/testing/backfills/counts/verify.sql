SELECT sum(n) = (SELECT count() FROM events WHERE id >= {from:UInt64} AND id < {to:UInt64}) AS ok FROM totals
