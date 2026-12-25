import { expect } from "@effect/vitest";
import { Effect } from "effect";
import { fixture, serverTests } from "./server.ts";

const view = (columns: string, select = "id") =>
  `CREATE MATERIALIZED VIEW mv TO totals ${columns} AS SELECT ${select} FROM events`;
const drop = "DROP VIEW mv";

const project = Effect.gen(function* () {
  const p = yield* fixture;
  const migrate = (...statements: string[]) =>
    Effect.andThen(
      p.addMigration("next", statements.join(";\n")),
      Effect.gen(function* () {
        const { confirmation } = yield* p.exec(["migrate", "plan"]);
        const token = confirmation ? ["--confirm", confirmation] : [];
        yield* p.exec(["migrate", "apply", ...token]);
      }),
    );
  const totals =
    "CREATE TABLE totals (id UInt32, a UInt32, A UInt32) ENGINE = MergeTree ORDER BY id";
  yield* p.file("schema/totals.sql", totals + ";");
  yield* migrate(totals);
  const clean = Effect.gen(function* () {
    expect(yield* p.exec(["schema", "diff"])).toEqual({ changes: [] });
  });
  const save = (sql: string) => p.file("schema/mv.sql", sql + ";");
  const reconcile = Effect.fnUntraced(function* (action: string) {
    const command = ["schema", action, "--preserve-history"];
    const plan = yield* p.exec(command);
    if (plan.sql.length)
      yield* p.exec([
        ...command,
        "--confirm",
        plan.confirmation,
        "--allow-destructive",
      ]);
    return plan.sql as string[];
  });
  return { ...p, migrate, clean, save, reconcile };
});

// Since 26.8 the server keeps the list of names in the definition. Before, it
// only uses it, so every test here has to pass on both.
serverTests("Materialized views with a list of names", (it) => {
  it.effect("deploys a view with names, and finds no difference", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.migrate(view("(a)"));
      yield* p.clean;
      yield* p.command("INSERT INTO events VALUES (7)");
      expect(yield* p.rows("SELECT id, a FROM totals")).toEqual([
        { id: 0, a: 7 },
      ]);
      // Later migrations, and a name that needs quotes.
      yield* p.migrate(drop, "ALTER TABLE totals ADD COLUMN `x y` UInt32");
      yield* p.migrate(view("(`x y`)", "id + (1)"));
      yield* p.clean;
      yield* p.save(view("(`x y`)", "id + (1)"));
      yield* p.command(drop + " SYNC");
      expect((yield* p.reconcile("restore")).at(-1)).toContain("x y");
      yield* p.clean;
    }),
  );

  it.effect("accepts both ways to store the same names, and nothing else", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const typed = view("(a UInt32)", "id AS a");
      for (const [written, stored] of [
        [view("(a)"), typed],
        [typed, view("(a)")],
      ] as const) {
        yield* p.migrate(written);
        yield* p.command(drop + " SYNC");
        yield* p.command(stored);
        yield* p.clean;
        // Without the alias, the value goes nowhere.
        for (const other of [
          view("(a UInt32)"),
          view("(id)"),
          view("(A UInt32)", "id AS A"),
        ]) {
          yield* p.command(drop + " SYNC");
          yield* p.command(other);
          yield* p.exec(["schema", "diff"], /"name":"mv","change":"changed"/);
        }
        expect(yield* p.reconcile("restore")).not.toEqual([]);
        yield* p.clean;
        yield* p.migrate(drop);
      }
    }),
  );

  it.effect("pushes and generates the same view only once", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const typed = view("(a UInt32)", "id AS a");
      yield* p.save(view("(a)"));
      yield* p.exec(["migrate", "generate", "view"]);
      yield* p.exec(["migrate", "apply"]);
      yield* p.clean;
      expect(yield* p.reconcile("push")).toEqual([]);
      // Only schema/ has the other form.
      yield* p.save(typed);
      yield* p.reconcile("push");
      expect(yield* p.reconcile("push")).toEqual([]);
    }),
  );

  // That word also starts a clause.
  it.effect("reads a column called DEFINER", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const totals =
        "CREATE TABLE named (DEFINER UInt32) ENGINE = MergeTree ORDER BY DEFINER";
      const named = (clause: string) =>
        `CREATE MATERIALIZED VIEW mv TO named (DEFINER) ${clause}AS SELECT id FROM events`;
      yield* p.file("schema/named.sql", totals + ";");
      yield* p.save(named(""));
      yield* p.migrate(totals, named(""));
      yield* p.clean;
      expect(yield* p.reconcile("push")).toEqual([]);
      yield* p.command(drop + " SYNC");
      yield* p.command(named("SQL SECURITY NONE "));
      yield* p.exec(
        ["schema", "diff"],
        /"runs":{"from":"no clause","to":"SQL SECURITY NONE"}/,
      );
      yield* p.exec(["schema", "push"], /mv has SQL SECURITY NONE/);
      yield* p.reconcile("restore");
      yield* p.clean;
    }),
  );
});
