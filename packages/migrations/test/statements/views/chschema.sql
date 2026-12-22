-- Source: https://github.com/PostHog/chschema
-- Commit: 709282647040299642a5c17499850dd646f599c1
-- Licence: MIT, see ../LICENSES.md

-- test/testdata/roundtrip/schema.sql
CREATE TABLE events
(
    timestamp DateTime,
    team_id Int64,
    event String,
    created_at DateTime DEFAULT now() COMMENT 'ingestion time' CODEC(Delta, ZSTD(1)) TTL created_at + toIntervalYear(1),
    event_count UInt64 MATERIALIZED 1,
    team_id_alias Int64 ALIAS team_id,
    maybe_value Nullable(Float64),
    CONSTRAINT team_id_positive CHECK team_id > 0
)
ENGINE = MergeTree
PRIMARY KEY team_id
ORDER BY (team_id, timestamp)
PARTITION BY toYYYYMM(timestamp)
TTL timestamp + toIntervalYear(2)
COMMENT 'product analytics events';
CREATE TABLE events_summary
(
    timestamp DateTime,
    team_id Int64,
    c UInt64
)
ENGINE = SummingMergeTree
ORDER BY (team_id, timestamp);
CREATE MATERIALIZED VIEW events_mv TO events_summary
AS SELECT timestamp, team_id, count() AS c
FROM events
GROUP BY timestamp, team_id;
