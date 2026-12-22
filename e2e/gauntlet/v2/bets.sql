CREATE TABLE bets
(
    id UInt64 CODEC(T64, ZSTD(1)),
    player UInt32,
    at DateTime64(9, 'Asia/Kathmandu') CODEC(Delta(8), LZ4HC(9)),
    day Date DEFAULT toDate(at, 'UTC'),
    `select` LowCardinality(String) DEFAULT 'from',
    stake Decimal(76, 20),
    dice Array(Tuple(face UInt8, odds Decimal(38, 10))),
    mood Enum8('bust' = -128, 'it''s fine' = 0, '🤑' = 127) DEFAULT 'it''s fine',
    tags Map(LowCardinality(String), Array(Nullable(String))),
    moons Nested(name String, craters Array(UInt8)),
    wallet UInt256,
    origin IPv6 DEFAULT '::ffff:127.0.0.1',
    nonce FixedString(16) DEFAULT unhex('00ff00ff00ff00ff00ff00ff00ff00ff'),
    raw String EPHEMERAL,
    raw_length UInt64 DEFAULT length(raw),
    anything Variant(String, UInt64, Array(Float64)),
    whatever Dynamic(max_types = 4),
    payload JSON,
    spot Point,
    seat Int64 DEFAULT -7,
    dealer LowCardinality(String) DEFAULT 'R2-D2',
    `ord²` Map(String, Tuple(a UInt8, b Array(Nullable(Decimal(9, 2))))) DEFAULT map('🎲', (toUInt8(length(dice)), [NULL, 1.5])) COMMENT 'added'';' CODEC(ZSTD(5)),
    twice UInt64 MATERIALIZED id * 2,
    pips UInt64 MATERIALIZED arraySum(d -> d.face, dice),
    `pips²` UInt64 ALIAS pips * pips,
    luck Float64 ALIAS arrayFold((acc, d) -> acc + d.face / 6, dice, toFloat64(0)),
    INDEX tag_bloom mapKeys(tags) TYPE bloom_filter(0.01) GRANULARITY 2,
    INDEX word lower(`select`) TYPE ngrambf_v1(3, 512, 2, 0) GRANULARITY 1,
    INDEX span (at, stake, mood) TYPE minmax GRANULARITY 3,
    PROJECTION by_mood (SELECT mood, count(), sum(stake), uniqState(player) GROUP BY mood),
    PROJECTION by_time (SELECT id, at, stake ORDER BY at),
    CONSTRAINT dice_exist CHECK notEmpty(dice) AND arrayAll(d -> tupleElement(d, 'face') BETWEEN 1 AND 20, dice),
    CONSTRAINT positive ASSUME stake >= 0
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(day)
PRIMARY KEY (intHash32(player), day)
ORDER BY (intHash32(player), day, id)
SAMPLE BY intHash32(player)
TTL day + INTERVAL 90 YEAR DELETE WHERE mood = 'bust', day + INTERVAL 50 YEAR RECOMPRESS CODEC(ZSTD(17))
SETTINGS index_granularity = 64, min_bytes_for_wide_part = 0, deduplicate_merge_projection_mode = 'rebuild', max_parts_to_merge_at_once = 50;
