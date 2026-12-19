SELECT
    {cost:Tuple(String, Decimal(18, 2))} AS cost,
    {prices:Array(Nullable(Decimal(38, 9)))} AS prices,
    {instants:Array(DateTime64(9, 'America/New_York'))} AS instants,
    {active:Bool} AS active,
    {uid:UUID} AS uid,
    {score:Float32} AS score,
    {label:LowCardinality(Nullable(String))} AS label,
    {day:Date} AS day,
    {historic:Date32} AS historic,
    {created:DateTime} AS created,
    {received:DateTime64(9, 'UTC')} AS received,
    {amount:Decimal(38, 9)} AS amount,
    {ids:Array(Nullable(UInt64))} AS ids,
    {pair:Tuple(String, UInt64)} AS pair,
    {point:Tuple(x Int32, y Int32)} AS point,
    {counts:Map(String, Nullable(UInt64))} AS counts
FROM boundaries WHERE id = {key:UInt64}
