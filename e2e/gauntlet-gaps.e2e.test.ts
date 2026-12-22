import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { cli, run } from "./fixtures.ts";
import { openEditor } from "./gauntlet/editor.ts";
import { emptyProject, serverTests } from "./server.ts";

// What the gauntlet had to avoid. Clickbox refuses each of these before it
// changes anything, but it should accept them. When you fix one, its test
// fails: move the SQL into the gauntlet and delete the test here.
const tables = {
  "schema/events.sql":
    "CREATE TABLE events (id UInt32) ENGINE = MergeTree ORDER BY id",
  "schema/copies.sql":
    "CREATE TABLE copies (id UInt32, n UInt8) ENGINE = MergeTree ORDER BY id",
};
const project = Effect.gen(function* () {
  const p = yield* emptyProject;
  for (const [path, sql] of Object.entries(tables)) yield* p.file(path, sql);
  return p;
});

serverTests("Gauntlet gaps", (it) => {
  it.effect(
    "the desired schema cannot hold a view that replaces its table",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        yield* p.file(
          "schema/view.sql",
          "CREATE MATERIALIZED VIEW v REFRESH EVERY 1 YEAR TO copies EMPTY AS SELECT id FROM events",
        );
        yield* p.fs.makeDirectory(p.dir + "/queries");
        yield* p.file("queries/ids.sql", "SELECT id FROM copies");
        yield* p.exec(["migrate", "generate", "initial"]);
        const check = ["node", cli, "check"] as const;
        yield* run(check, undefined, undefined, p.dir);
        yield* run(
          [...check, "--source", "desired"],
          undefined,
          /No table copies exists at this point/,
          p.dir,
        );
      }),
  );

  it.effect(
    "a column with a quoted name can be created but never changed",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        const table = (column: string) =>
          p.file(
            "schema/events.sql",
            `CREATE TABLE events (id UInt32${column}) ENGINE = MergeTree ORDER BY id`,
          );
        yield* table(", `unit price` UInt8");
        yield* p.exec(["migrate", "generate", "initial"]);
        const generate = ["migrate", "generate", "next", "--allow-destructive"];
        for (const column of [
          "",
          ", `unit price` UInt8 DEFAULT 1",
          ", `unit price` UInt8 COMMENT 'cents'",
        ]) {
          yield* table(column);
          yield* p.exec(generate, /unit price: Unsupported column identifier/);
        }
      }),
  );

  it.effect("seed rows cannot hold arrays, tuples or maps", () =>
    Effect.gen(function* () {
      for (const [type, value] of [
        ["Array(String)", "['a']"],
        ["Tuple(String, UInt8)", "('a', 1)"],
        ["Map(String, UInt8)", "{'a': 1}"],
      ]) {
        const p = yield* emptyProject;
        yield* p.fs.remove(p.dir + "/schema", { recursive: true });
        yield* p.addMigration(
          "seed",
          `CREATE TABLE seeds (x ${type}) ENGINE = Memory;\nINSERT INTO seeds VALUES (${value})`,
        );
        yield* p.exec(["migrate", "check"], /needs .* literal VALUES rows/);
      }
    }),
  );

  it.effect("restore cannot put back a column that a view writes", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.file(
        "schema/view.sql",
        "CREATE MATERIALIZED VIEW v TO copies AS SELECT id, toUInt8(1) AS n FROM events",
      );
      yield* p.exec(["migrate", "generate", "initial"]);
      yield* p.exec(["migrate", "apply"]);
      yield* p.command("ALTER TABLE copies DROP COLUMN n");
      yield* p.exec(
        ["schema", "restore", "--allow-destructive", "--preserve-history"],
        /Dependent materialized view v must be removed or replaced first/,
      );
    }),
  );

  it.effect(
    "rebase stops working once any migration waited for a backfill",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        yield* p.exec(["migrate", "generate", "initial"]);
        yield* p.exec(["migrate", "apply"]);
        yield* p.command("INSERT INTO events VALUES (1)");
        yield* p.fs.makeDirectory(p.dir + "/backfills/copy", {
          recursive: true,
        });
        const bounds = "id >= {from:UInt64} AND id < {to:UInt64}";
        const [initial] = (yield* p.fs.readDirectory(p.migrations)).filter(
          (name) => name.endsWith("_initial"),
        );
        yield* p.file(
          "backfills/copy/backfill.json",
          JSON.stringify({
            version: 2,
            source: "events",
            destination: "copies",
            requires: initial,
            range: { column: "id", type: "UInt64", from: 0, to: 2 },
            strategy: "range",
            batchSize: 2,
          }),
        );
        yield* p.file(
          "backfills/copy/backfill.sql",
          `INSERT INTO copies (id) SELECT id FROM events WHERE ${bounds}`,
        );
        yield* p.file(
          "backfills/copy/verify.sql",
          `SELECT count() = 1 AS ok FROM copies WHERE ${bounds}`,
        );
        yield* p.exec(["backfill", "run", "copy", "--ingestion-paused"]);
        const waited = yield* p.addMigration(
          "waited",
          "ALTER TABLE copies MODIFY COMMENT 'filled'",
        );
        yield* p.file(
          `migrations/${waited}/requires.json`,
          '{"backfill":"copy"}',
        );
        yield* p.exec(["migrate", "apply"]);
        const late = yield* p.addMigration(
          "late",
          "ALTER TABLE events MODIFY COMMENT 'late'",
        );
        yield* p.fs.rename(
          p.migrations + "/" + late,
          p.migrations + "/20200101000000_late",
        );
        yield* p.exec(
          ["migrate", "rebase", "20200101000000_late"],
          /without backfill dependencies/,
        );
      }),
  );

  it.effect(
    "the editor previews no row that has an enum or an IP address",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        yield* p.fs.remove(p.dir + "/schema", { recursive: true });
        yield* run(["node", cli, "init"], undefined, undefined, p.dir);
        yield* p.addMigration(
          "visits",
          "CREATE TABLE visits (id UInt32, ip IPv6, kind Enum8('a' = 1)) ENGINE = MergeTree ORDER BY id",
        );
        const editor = yield* openEditor(p.dir, "queries/visits.sql");
        for (const [columns, preview] of [
          ["id", "type Row = {\n  id: number;\n}"],
          ["id, ip", undefined],
          ["id, kind", undefined],
        ]) {
          yield* editor.edit(`SELECT ${columns} FROM visits`);
          yield* editor.diagnostics((found) => found.toEqual([]));
          expect(yield* editor.hover(0), columns).toBe(preview);
        }
      }),
  );
});
