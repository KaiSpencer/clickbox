import { Effect } from "effect";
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
});
