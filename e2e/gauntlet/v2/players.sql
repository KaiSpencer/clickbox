CREATE TABLE players
(
    id UInt32,
    `group` LowCardinality(Nullable(String)) COMMENT 'It''s a keyword; -- not a comment, /* nor is this */ {nor:String}',
    `naïve 🎲 name` String,
    version UInt64,
    deleted UInt8
)
ENGINE = ReplacingMergeTree(version, deleted)
ORDER BY id
COMMENT 'Players; DROP DATABASE casino; /*';
