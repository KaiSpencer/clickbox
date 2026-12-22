import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { emptyProject, serverTests } from "./server.ts";

const table =
  "CREATE TABLE t (id UInt32, d DateTime) ENGINE = MergeTree ORDER BY id";
const oldServer = (version: string) => version.startsWith("26.3.");

serverTests("Added columns", (it) => {
  it.effect("full declarations apply to stored rows without drift", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration("initial", table);
      yield* project.exec(["migrate", "apply"]);
      yield* project.command("INSERT INTO t VALUES (7, '2026-01-02 03:04:05')");
      yield* project.addMigration(
        "columns",
        [
          "day Date DEFAULT toDate(d) COMMENT 'when' CODEC(Delta, ZSTD(3)) AFTER id",
          "twice UInt64 MATERIALIZED id * 2 FIRST",
          "label String ALIAS concat('n', toString(twice))",
          "raw String EPHEMERAL COMMENT '' AFTER day",
          "size UInt64 DEFAULT length(raw)",
          "`n.k` Array(LowCardinality(String))",
          "kind Enum8('a' = 1, 'b' = 2) DEFAULT 'b' AFTER `n.k`",
        ]
          .map((column) => "ALTER TABLE t ADD COLUMN " + column)
          .join(";\n"),
      );
      const plan = yield* project.exec(["migrate", "plan"]);
      expect(plan.confirmation).toBeUndefined();
      yield* project.exec(["migrate", "apply"]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
      yield* project.command(
        "INSERT INTO t (id, d, raw) VALUES (8, '2026-01-03 00:00:00', 'four')",
      );
      expect(
        yield* project.rows(
          "SELECT id, toString(day) AS day, label, toUInt32(size) AS size, toString(kind) AS kind FROM t ORDER BY id",
        ),
      ).toEqual([
        { id: 7, day: "2026-01-02", label: "n14", size: 0, kind: "b" },
        { id: 8, day: "2026-01-03", label: "n16", size: 4, kind: "b" },
      ]);
    }),
  );

  it.effect("a TTL needs approval unless the migration made the table", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      const ttl = (name: string) =>
        `ALTER TABLE t ADD COLUMN ${name} String DEFAULT 'x' TTL d + INTERVAL 1 DAY`;
      yield* project.addMigration("initial", table + ";\n" + ttl("a"));
      yield* project.exec(["migrate", "apply"]);
      yield* project.addMigration("later", ttl("b"));
      const plan = yield* project.exec(["migrate", "plan"]);
      expect(plan.statements.at(-1).warning).toBe(
        "ClickHouse replaces expired values with the column's default.",
      );
      yield* project.exec(["migrate", "apply"], /require current approval/);
      yield* project.exec(["migrate", "apply", "--confirm", plan.confirmation]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
    }),
  );

  it.effect("plan warns about clauses that older servers ignore", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration("initial", table);
      yield* project.exec(["migrate", "apply"]);
      yield* project.addMigration(
        "columns",
        "ALTER TABLE t ADD COLUMN a UInt32 STATISTICS(uniq);\nALTER TABLE t ADD COLUMN b UInt32 CODEC(ZSTD) COMMENT 'b'",
      );
      const [server] = yield* project.rows("SELECT version() AS version");
      const old = oldServer((server as { version: string }).version);
      const plan = yield* project.exec(["migrate", "plan"]);
      expect(
        plan.statements.slice(-2).map((s: { warning?: string }) => s.warning),
      ).toEqual(
        old
          ? [
              expect.stringMatching(
                /ignores the STATISTICS of a new column, which leaves schema drift\.$/,
              ),
              expect.stringMatching(
                /needs a column's COMMENT before its CODEC\.$/,
              ),
            ]
          : [undefined, undefined],
      );
    }),
  );

  // Unlike MODIFY COLUMN, so the other TTLs of the table need no new approval.
  it.effect("a new column with a TTL does not apply the table's TTL", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.command(
        "CREATE TABLE t (id UInt32, d Date) ENGINE = MergeTree ORDER BY id TTL d",
      );
      yield* project.command("SYSTEM STOP TTL MERGES t");
      yield* project.command(
        "INSERT INTO t VALUES (1, '2020-01-01'), (2, '2099-01-01')",
      );
      yield* project.command("ALTER TABLE t ADD COLUMN v UInt8 TTL d");
      expect(
        yield* project.rows(
          "SELECT command FROM system.mutations WHERE database = currentDatabase()",
        ),
      ).toEqual([]);
      expect(yield* project.rows("SELECT id FROM t ORDER BY id")).toEqual([
        { id: 1 },
        { id: 2 },
      ]);
    }),
  );
});
