import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { emptyProject, serverTests } from "./server.ts";

const table =
  "CREATE TABLE t (id UInt32, d Date) ENGINE = MergeTree ORDER BY id TTL d + INTERVAL 1 YEAR";

serverTests("Setting changes", (it) => {
  it.effect("settings change in place without approval", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration("initial", table);
      yield* project.exec(["migrate", "apply"]);
      yield* project.command("INSERT INTO t VALUES (1, '2099-01-01')");
      yield* project.addMigration(
        "set",
        "ALTER TABLE t MODIFY SETTING ttl_only_drop_parts = 1, merge_with_ttl_timeout = 3600, default_compression_codec = 'LZ4';\nALTER TABLE t MODIFY SETTING merge_with_ttl_timeout = 7200, materialize_ttl_recalculate_only",
      );
      yield* project.exec(["migrate", "apply"]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
      yield* project.addMigration(
        "rename",
        "ALTER TABLE t RESET SETTING default_compression_codec, ttl_only_drop_parts, min_bytes_for_wide_part;\nRENAME TABLE t TO u",
      );
      const plan = yield* project.exec(["migrate", "plan"]);
      yield* project.exec(["migrate", "apply", "--confirm", plan.confirmation]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
      expect(yield* project.rows("SELECT id FROM u")).toEqual([{ id: 1 }]);
      expect(
        yield* project.rows(
          "SELECT count() AS n FROM system.mutations WHERE database = currentDatabase()",
        ),
      ).toEqual([{ n: 0 }]);
    }),
  );

  it.effect("generated changes keep rows that only the old TTL expires", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      const schema = (tail: string) =>
        project.file(
          "schema/events.sql",
          `CREATE TABLE t (id UInt32, d Date) ENGINE = MergeTree ORDER BY id TTL ${tail};`,
        );
      yield* schema("d + INTERVAL 1 YEAR SETTINGS ttl_only_drop_parts = 1");
      yield* project.exec(["migrate", "generate", "initial"]);
      yield* project.exec(["migrate", "apply"]);
      yield* project.command("SYSTEM STOP TTL MERGES t");
      yield* project.command(
        "INSERT INTO t VALUES (1, '2020-01-01'), (2, '2099-01-01')",
      );
      const rows = "SELECT id FROM t ORDER BY id";
      expect(yield* project.rows(rows)).toHaveLength(2);
      yield* schema("d + INTERVAL 50 YEAR");
      const { sql } = yield* project.exec([
        "migrate",
        "generate",
        "settings",
        "--allow-destructive",
      ]);
      expect(sql).toEqual([
        "ALTER TABLE t REMOVE TTL;",
        "ALTER TABLE t RESET SETTING ttl_only_drop_parts;",
        "ALTER TABLE t MODIFY TTL d + toIntervalYear(50);",
      ]);
      const plan = yield* project.exec(["migrate", "plan"]);
      yield* project.exec(["migrate", "apply", "--confirm", plan.confirmation]);
      yield* project.command("SYSTEM START TTL MERGES t");
      yield* project.command("OPTIMIZE TABLE t FINAL");
      expect(yield* project.rows(rows)).toHaveLength(2);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
    }),
  );

  it.effect.each<readonly [string, string, readonly number[], number]>([
    ["", "max_rows_to_keep = 2", [1, 2, 3], 2],
    // One insert can go beyond the limit until any setting changes.
    ["SETTINGS max_rows_to_keep = 2", "compress = 1", [], 0],
  ])(
    "changing a Memory table with %s to %s needs approval",
    ([before, change, inserts, left]) =>
      Effect.gen(function* () {
        const project = yield* emptyProject;
        yield* project.addMigration(
          "initial",
          "CREATE TABLE t (id UInt32) ENGINE = Memory " + before,
        );
        yield* project.exec(["migrate", "apply"]);
        for (const id of inserts)
          yield* project.command(`INSERT INTO t VALUES (${id})`);
        // ClickHouse sometimes trims these rows during the INSERT itself.
        for (let tries = 0; !inserts.length && tries < 20; tries++) {
          yield* project.command("INSERT INTO t VALUES (1), (2), (3)");
          if ((yield* project.rows("SELECT id FROM t")).length === 3) break;
          yield* project.command("TRUNCATE TABLE t");
        }
        yield* project.addMigration(
          "change",
          "ALTER TABLE t MODIFY SETTING " + change,
        );
        yield* project.exec(["migrate", "apply"], /require current approval/);
        expect(yield* project.rows("SELECT id FROM t")).toHaveLength(3);
        const plan = yield* project.exec(["migrate", "plan"]);
        expect(plan.statements.at(-1).warning).toBe(
          "Changing a setting of a Memory table deletes the rows beyond its limits at once.",
        );
        yield* project.exec([
          "migrate",
          "apply",
          "--confirm",
          plan.confirmation,
        ]);
        expect(yield* project.rows("SELECT id FROM t")).toHaveLength(left);
        expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
      }),
  );

  // Applies the table, then gives it other settings and one expired row.
  const drifted = (recorded: string, live: string, column = "") =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      const table = (columns: string, tail: string) =>
        `CREATE TABLE t (id UInt32, d Date${columns}) ENGINE = MergeTree ORDER BY id ${tail}`;
      yield* project.addMigration(
        "initial",
        table(column && ", " + column, recorded),
      );
      yield* project.exec(["migrate", "apply"]);
      yield* project.exec(["schema", "diff"]);
      yield* project.command("DROP TABLE t SYNC");
      yield* project.command(table("", live));
      yield* project.command("INSERT INTO t VALUES (1, '2020-01-01')");
      const accepted = yield* project.exec(["schema", "accept"]);
      yield* project.exec([
        "schema",
        "accept",
        "--confirm",
        accepted.confirmation,
      ]);
      return project;
    });

  it.effect("restore resets settings before it sets a TTL", () =>
    Effect.gen(function* () {
      const project = yield* drifted(
        "TTL d + INTERVAL 1 YEAR SETTINGS merge_with_ttl_timeout = 120",
        "SETTINGS merge_with_ttl_timeout = 60, materialize_ttl_recalculate_only = 1",
      );
      const preview = yield* project.exec(["schema", "restore"]);
      expect(preview.sql).toEqual([
        "ALTER TABLE t MODIFY SETTING merge_with_ttl_timeout = 120;",
        "ALTER TABLE t RESET SETTING materialize_ttl_recalculate_only;",
        "ALTER TABLE t MODIFY TTL d + toIntervalYear(1);",
      ]);
      yield* project.exec([
        "schema",
        "restore",
        "--allow-destructive",
        "--confirm",
        preview.confirmation,
      ]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
    }),
  );

  it.effect("restore refuses a setting that cannot be reset", () =>
    Effect.gen(function* () {
      const project = yield* drifted(
        "SETTINGS merge_with_ttl_timeout = 120",
        "SETTINGS merge_with_ttl_timeout = 60, index_granularity_bytes = 10485760",
      );
      yield* project.exec(
        ["schema", "restore"],
        /rebuild_required: SETTINGS \(index_granularity_bytes\)/,
      );
    }),
  );

  it.effect("restore refuses a fixed setting that needs another one", () =>
    Effect.gen(function* () {
      const project = yield* drifted(
        "",
        "SETTINGS index_granularity_bytes = 512, min_index_granularity_bytes = 256",
      );
      yield* project.exec(
        ["schema", "restore"],
        /rebuild_required: SETTINGS \(index_granularity_bytes\)/,
      );
    }),
  );

  it.effect("restore resets a setting that replay does not support first", () =>
    Effect.gen(function* () {
      const project = yield* drifted(
        "SETTINGS merge_with_ttl_timeout = 120",
        "SETTINGS merge_with_ttl_timeout = 60, storage_policy = 'default'",
      );
      // Newer than the embedded engine, on servers that have it.
      const recent = "group_fsync_before_insert_finish";
      const known = yield* project.rows(
        `SELECT 1 FROM system.merge_tree_settings WHERE name = '${recent}'`,
      );
      if (known.length)
        yield* project.command(`ALTER TABLE t MODIFY SETTING ${recent} = 1`);
      const preview = yield* project.exec(["schema", "restore"]);
      expect(preview.sql.toSorted()).toEqual([
        "ALTER TABLE t MODIFY SETTING merge_with_ttl_timeout = 120;",
        ...(known.length ? [`ALTER TABLE t RESET SETTING ${recent};`] : []),
        "ALTER TABLE t RESET SETTING storage_policy;",
      ]);
      expect(preview.sql.at(-1)).toContain("merge_with_ttl_timeout");
      yield* project.exec([
        "schema",
        "restore",
        "--confirm",
        preview.confirmation,
      ]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
    }),
  );

  it.effect("restore sets no TTL with a setting that replay cannot run", () =>
    Effect.gen(function* () {
      const project = yield* drifted(
        "TTL d + INTERVAL 1 YEAR",
        "SETTINGS storage_policy = 'default'",
      );
      const reason =
        /Review and run this first: ALTER TABLE t RESET SETTING storage_policy;/;
      yield* project.exec(["schema", "restore"], reason);
      // The same for the TTL of a column that restore adds.
      const column = yield* drifted(
        "",
        "SETTINGS storage_policy = 'default'",
        "x UInt8 TTL d",
      );
      yield* column.exec(["schema", "restore"], reason);
      // A default that only mentions a TTL has none.
      const text = yield* drifted(
        "",
        "SETTINGS storage_policy = 'default'",
        "label String DEFAULT 'TTL'",
      );
      expect((yield* text.exec(["schema", "restore"])).sql).toEqual([
        "ALTER TABLE t RESET SETTING storage_policy;",
        "ALTER TABLE t ADD COLUMN label String DEFAULT 'TTL';",
      ]);
    }),
  );

  it.effect("a setting that the server does not know can be corrected", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration("initial", table);
      yield* project.exec(["migrate", "apply"]);
      const setting = "allow_dimensions_outside_sorting_key";
      const known = yield* project.rows(
        `SELECT 1 FROM system.merge_tree_settings WHERE name = '${setting}'`,
      );
      const name = yield* project.addMigration(
        "set",
        `ALTER TABLE t MODIFY SETTING ${setting} = 1`,
      );
      const plan = yield* project.exec(["migrate", "plan"]);
      if (known.length) {
        expect(plan.statements.at(-1).warning).toBeUndefined();
        yield* project.exec(["migrate", "apply"]);
      } else {
        expect(plan.statements.at(-1).warning).toContain(
          "does not know the setting " + setting,
        );
        yield* project.exec(
          ["migrate", "apply"],
          /rejected this statement .* and changed nothing/,
        );
        yield* project.file(
          `migrations/${name}/migration.sql`,
          "ALTER TABLE t MODIFY SETTING ttl_only_drop_parts = 1",
        );
        yield* project.exec(["migrate", "apply"]);
      }
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
    }),
  );
});
