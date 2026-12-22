import { join } from "node:path";
import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { emptyProject, serverTests } from "./server.ts";

const tables = [
  "CREATE TABLE s (id UInt32) ENGINE = MergeTree ORDER BY id",
  "CREATE TABLE t (id UInt32) ENGINE = MergeTree ORDER BY id",
  "CREATE TABLE other (id UInt32) ENGINE = MergeTree ORDER BY id",
];
const replacing =
  "CREATE MATERIALIZED VIEW w REFRESH EVERY 1 YEAR TO t EMPTY AS SELECT id FROM s";

// Clickbox cannot manage a view with REFRESH and without APPEND, but someone
// else can create one that writes to a managed table.
serverTests("Unmanaged views that replace a managed table", (it) => {
  it.effect("protects the table before and after the first refresh", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration("tables", tables.join(";\n"));
      yield* project.exec(["migrate", "apply"]);
      yield* project.command(replacing);

      // Nothing has changed yet, so only changes to t are refused.
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
      yield* project.addMigration(
        "other",
        "ALTER TABLE other ADD COLUMN n UInt8",
      );
      yield* project.exec(["migrate", "apply"]);
      const change = yield* project.addMigration(
        "change",
        "ALTER TABLE t MODIFY COMMENT 'daily'",
      );
      const undone =
        /View \w+\.w, which Clickbox does not manage, replaces t on every refresh, which can undo this change/;
      yield* project.exec(["migrate", "plan"], undone);
      yield* project.exec(["migrate", "apply"], undone);
      yield* project.fs.remove(join(project.migrations, change), {
        recursive: true,
      });

      yield* project.command("INSERT INTO s VALUES (1)");
      yield* project.command("SYSTEM REFRESH VIEW w");
      yield* project.command("SYSTEM WAIT VIEW w");
      yield* project.exec(
        ["schema", "diff"],
        /"change":"replaced".*"view":"\w+\.w"/,
      );
      yield* project.exec(
        ["migrate", "plan"],
        /Managed schema drift.*View \w+\.w replaces t on every refresh/,
      );
      yield* project.exec(
        ["schema", "accept"],
        /View \w+\.w replaces this table on every refresh. Drop that view/,
      );

      yield* project.command("DROP VIEW w");
      const { confirmation } = yield* project.exec(["schema", "accept"]);
      yield* project.exec(["schema", "accept", "--confirm", confirmation]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
      yield* project.addMigration(
        "change",
        "ALTER TABLE t MODIFY COMMENT 'daily'",
      );
      yield* project.exec(["migrate", "apply"]);
      expect(yield* project.rows("SELECT id FROM t")).toEqual([{ id: 1 }]);
    }),
  );

  it.effect("schema restore leaves the table alone", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration("tables", tables.join(";\n"));
      yield* project.exec(["migrate", "apply"]);
      yield* project.command(replacing);
      const flags = ["--preserve-history", "--allow-destructive"];
      const refused =
        /View \w+\.w.* replaces .* on every refresh, which can undo this change/;
      // Local replay cannot run this setting, so restore resets it separately.
      yield* project.command(
        "ALTER TABLE t MODIFY SETTING storage_policy = 'default'",
      );
      yield* project.exec(["schema", "restore", ...flags], refused);
      yield* project.command("ALTER TABLE t RESET SETTING storage_policy");
      yield* project.command("ALTER TABLE t MODIFY COMMENT 'by hand'");
      yield* project.exec(["schema", "restore", ...flags], refused);
      yield* project.command("DROP VIEW w");
      const { sql } = yield* project.exec(["schema", "restore", ...flags]);
      expect(sql).toHaveLength(1);
    }),
  );

  it.effect(
    "adoption skips temporary tables and refuses the replaced one",
    () =>
      Effect.gen(function* () {
        const project = yield* emptyProject;
        for (const directory of [
          project.migrations,
          join(project.migrations, "..", "schema"),
        ])
          yield* project.fs.remove(directory, { recursive: true, force: true });
        // What a server crash leaves behind.
        const leftover = ".tmp.inner_id." + crypto.randomUUID();
        for (const sql of [
          ...tables,
          replacing,
          `CREATE TABLE \`${leftover}\` AS t`,
        ])
          yield* project.command(sql);
        const refused = /t: View \w+\.w replaces this table on every refresh/;
        yield* project.exec(["migrate", "adopt"], refused);
        yield* project.exec(["migrate", "adopt", "--table", "t"], refused);
        yield* project.command("DROP VIEW w");
        const adopted = yield* project.exec(["migrate", "adopt"]);
        expect(adopted.objects).toEqual(["other", "s", "t"]);
        expect(adopted.skipped).toEqual([leftover]);
        // The view can also appear between the export and the record.
        yield* project.command(replacing);
        yield* project.exec(["migrate", "adopt", "--apply"], refused);
        yield* project.command("DROP VIEW w");
        yield* project.exec(["migrate", "adopt", "--apply"]);
        expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
      }),
  );
});
