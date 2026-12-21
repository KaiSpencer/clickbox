import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { Database } from "@clickbox/core";
import {
  alignLive,
  differences,
  readSchema,
  replayed,
} from "@clickbox/migrations/catalog";
import type { MigrationSteps } from "@clickbox/migrations/source";
import { database, emptyProject, serverTests } from "./server.ts";

// Definitions that local replay and a server render differently. Most are not
// supported in migrations yet, so run them on both engines and compare.
const definitions = [
  [
    "events",
    "CREATE TABLE events (id UInt64, user_id UInt64, kind LowCardinality(String), n UInt32, tags Array(String), at DateTime) ENGINE = MergeTree ORDER BY (id, at) TTL at + INTERVAL 30 DAY SETTINGS ttl_only_drop_parts = 1, index_granularity = 1024 COMMENT 'raw, SETTINGS a = 1'",
  ],
  [
    "users",
    "CREATE TABLE users (id UInt64, org String) ENGINE = MergeTree ORDER BY id",
  ],
  [
    "states",
    "CREATE TABLE states (org String, uniques AggregateFunction(uniq, UInt64), q AggregateFunction(quantiles(0.5, 0.9), UInt32), total SimpleAggregateFunction(sum, UInt64)) ENGINE = AggregatingMergeTree ORDER BY org",
  ],
  [
    "joined",
    "CREATE MATERIALIZED VIEW joined TO states AS SELECT u.org AS org, uniqState(e.user_id) AS uniques, quantilesState(0.5, 0.9)(e.n) AS q, sum(toUInt64(e.n)) AS total FROM events AS e INNER JOIN users AS u ON u.id = e.user_id GROUP BY org",
  ],
  ["ids", "CREATE TABLE ids (id UInt64) ENGINE = MergeTree ORDER BY id"],
  [
    "nested",
    "CREATE MATERIALIZED VIEW nested TO ids AS WITH known AS (SELECT id FROM users) SELECT id FROM (SELECT user_id AS id FROM events WHERE user_id IN (SELECT id FROM known)) AS s LEFT JOIN (SELECT id AS other FROM users) AS o ON o.other = s.id",
  ],
  [
    "listed",
    "CREATE MATERIALIZED VIEW listed TO ids AS SELECT e.id AS id FROM events AS e, users AS u WHERE e.user_id = u.id",
  ],
  [
    "membership",
    "CREATE MATERIALIZED VIEW membership TO ids AS SELECT id FROM events WHERE user_id IN ids",
  ],
  [
    "tagged",
    "CREATE MATERIALIZED VIEW tagged TO ids AS SELECT e.id AS id FROM events AS e ARRAY JOIN e.tags AS tag",
  ],
  [
    "narrowed",
    "CREATE MATERIALIZED VIEW narrowed TO ids (id UInt8) AS SELECT id FROM events",
  ],
] as const;
const steps = definitions.map(([target, sql]) => ({
  kind: sql.startsWith("CREATE TABLE") ? "create" : "view",
  target,
  sql,
})) as unknown as MigrationSteps;

// The embedded engine is one instance per process, so replay it once.
const replay = Effect.gen(function* () {
  const db = yield* Database;
  for (const step of steps) yield* db.command(step.sql);
  return yield* replayed(yield* readSchema(db), steps);
}).pipe(Effect.provide(Database.chdb));

serverTests("Rendered definitions", (it) => {
  it.effect("a server and local replay agree, and real changes show", () =>
    Effect.gen(function* () {
      const expected = yield* replay;
      const target = yield* database;
      const db = yield* Database.pipe(Effect.provide(target.db));
      for (const step of steps) yield* db.command(step.sql);
      const compare = Effect.gen(function* () {
        return differences(
          expected,
          yield* alignLive(db, expected, steps, yield* readSchema(db)),
        );
      });
      expect(expected).toHaveLength(definitions.length);
      expect(yield* compare).toEqual([]);

      // Each change must be reported, then disappear when it is undone.
      const changes = [
        [
          "users",
          "ALTER TABLE users MODIFY SETTING auto_statistics_types = ''",
          "ALTER TABLE users RESET SETTING auto_statistics_types",
        ],
        [
          "users",
          "ALTER TABLE users MODIFY SETTING merge_with_ttl_timeout = 3600",
          "ALTER TABLE users RESET SETTING merge_with_ttl_timeout",
        ],
        [
          "events",
          "ALTER TABLE events MODIFY SETTING ttl_only_drop_parts = 0",
          "ALTER TABLE events MODIFY SETTING ttl_only_drop_parts = 1",
        ],
        [
          "events",
          "ALTER TABLE events MODIFY COMMENT 'other'",
          "ALTER TABLE events MODIFY COMMENT 'raw, SETTINGS a = 1'",
        ],
        [
          "events",
          "ALTER TABLE events MODIFY TTL at + INTERVAL 31 DAY",
          "ALTER TABLE events MODIFY TTL at + INTERVAL 30 DAY",
        ],
      ] as const;
      for (const [name, change, undo] of changes) {
        yield* db.command(change);
        expect((yield* compare).map((c) => c.name)).toEqual([name]);
        yield* db.command(undo);
        expect(yield* compare).toEqual([]);
      }
      const views = [
        ["listed", "TO ids (id UInt8)", "TO ids"],
        ["narrowed", "TO ids", "TO ids (id UInt8)"],
        ["joined", "sum(toUInt64(e.id))", "sum(toUInt64(e.n))"],
        ["joined", "LEFT JOIN", "INNER JOIN"],
      ] as const;
      for (const [name, changed, original] of views) {
        const sql = definitions.find(([n]) => n === name)![1];
        yield* db.command("DROP VIEW " + name);
        yield* db.command(sql.replace(original, changed));
        expect((yield* compare).map((c) => c.name)).toEqual([name]);
        yield* db.command("DROP VIEW " + name);
        yield* db.command(sql);
      }
      expect(yield* compare).toEqual([]);
    }),
  );

  it.effect(
    "restores settings in any order and compares named state versions",
    () =>
      Effect.gen(function* () {
        const project = yield* emptyProject;
        yield* project.addMigration(
          "initial",
          "CREATE TABLE t (id UInt32, a `AggregateFunction`(2, uniq, UInt64)) ENGINE = MergeTree ORDER BY id",
        );
        yield* project.exec(["migrate", "apply"]);
        yield* project.exec(["schema", "diff"]);
        // A server keeps the written order, so index_granularity comes last.
        yield* project.command("DROP TABLE t SYNC");
        yield* project.command(
          "CREATE TABLE t (id UInt32, a AggregateFunction(2, uniq, UInt64)) ENGINE = MergeTree ORDER BY id SETTINGS ttl_only_drop_parts = 1, index_granularity = 8192",
        );
        const accepted = yield* project.exec(["schema", "accept"]);
        yield* project.exec([
          "schema",
          "accept",
          "--confirm",
          accepted.confirmation,
        ]);
        const preview = yield* project.exec(["schema", "restore"]);
        expect(preview.sql).toEqual([
          "ALTER TABLE t RESET SETTING ttl_only_drop_parts;",
        ]);
        yield* project.exec([
          "schema",
          "restore",
          "--confirm",
          preview.confirmation,
        ]);
        yield* project.exec(["schema", "diff"]);
        // A migration that names a state version must match it exactly.
        yield* project.command("ALTER TABLE t DROP COLUMN a");
        yield* project.command(
          "ALTER TABLE t ADD COLUMN a AggregateFunction(0, uniq, UInt64)",
        );
        yield* project.exec(["schema", "diff"], /"change":"changed"/);
      }),
  );

  it.effect("reports and restores a setting that replay would inject", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration(
        "initial",
        "CREATE TABLE t (id UInt32, users AggregateFunction(uniq, UInt64)) ENGINE = MergeTree ORDER BY id",
      );
      yield* project.exec(["migrate", "apply"]);
      yield* project.exec(["schema", "diff"]);
      yield* project.command(
        "ALTER TABLE t MODIFY SETTING auto_statistics_types = '', default_compression_codec = 'LZ4'",
      );
      const preview = yield* project.exec(["schema", "restore"]);
      expect(preview.sql).toEqual([
        "ALTER TABLE t RESET SETTING auto_statistics_types;",
        "ALTER TABLE t RESET SETTING default_compression_codec;",
      ]);
      yield* project.exec([
        "schema",
        "restore",
        "--confirm",
        preview.confirmation,
      ]);
      yield* project.exec(["schema", "diff"]);
    }),
  );
});
