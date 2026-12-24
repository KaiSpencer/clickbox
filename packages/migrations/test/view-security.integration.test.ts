import { expect, it } from "@effect/vitest";
import { classifyMigration } from "@clickbox/core/lexer";
import { platform } from "@clickbox/core/platform";
import { Effect, FileSystem } from "effect";
import { join } from "node:path";
import { align, differences } from "../src/catalog.ts";
import type { Options } from "../src/changes.ts";
import { generate } from "../src/generate.ts";
import { classify } from "../src/model.ts";
import { review } from "../src/review.ts";
import { adaptLocal } from "../src/adapt.ts";
import { ordinaryParts } from "../src/definition.ts";
import { reconstruct } from "../src/schema.ts";
import { validateDeployment } from "../src/validate.ts";

const t = "CREATE TABLE t (id UInt32, a UInt8) ENGINE=MergeTree ORDER BY id";
const view = (clause: string, rest = "") =>
  `CREATE VIEW v ${clause && clause + " "}AS SELECT id FROM t${rest}`;
const again = (sql: string) => sql.replace("CREATE", "CREATE OR REPLACE");
const definer = "DEFINER = a SQL SECURITY DEFINER";
const invoker = "SQL SECURITY INVOKER";
const none = "SQL SECURITY NONE";
const drop = "DROP VIEW v";

// Each inner list is one migration.
const history = (migrations: readonly (readonly string[])[]) =>
  Effect.forEach(
    migrations.flatMap((statements, m) =>
      statements.map((sql, i) => ({ sql, path: `${m}/migration.sql#${i}` })),
    ),
    ({ sql, path }) =>
      Effect.map(classifyMigration(sql), (step) => ({
        ...step,
        sql,
        path,
        digest: "test",
      })),
  );

const unreadable = "Cannot read who runs this view";
it.effect.each<readonly [string, true | string]>([
  [definer, true],
  ["DEFINER = `a b` SQL SECURITY DEFINER", true],
  // A quoted name, not the account of the session.
  ["DEFINER = `CURRENT_USER` SQL SECURITY DEFINER", true],
  ["SQL SECURITY DEFINER DEFINER = a", true],
  [invoker, true],
  [none, true],
  ["(id UInt32) " + definer + " COMMENT 'SQL SECURITY NONE'", true],
  ["SQL SECURITY DEFINER", "Name the user who runs this view"],
  [
    "DEFINER = CURRENT_USER SQL SECURITY DEFINER",
    "Name the user who runs this view",
  ],
  ["DEFINER = a", "clear who runs this view: " + definer + "."],
  [
    "DEFINER = `a b`",
    "clear who runs this view: DEFINER = `a b` SQL SECURITY DEFINER.",
  ],
  ["DEFINER = a@localhost SQL SECURITY DEFINER", "a user with a host"],
  ["DEFINER = 'a' SQL SECURITY DEFINER", "not in single quotes"],
  ["DEFINER = a " + invoker, "no effect with SQL SECURITY INVOKER"],
  ["DEFINER = a " + none, "no effect with SQL SECURITY NONE"],
  ["DEFINER = `a\\`b` SQL SECURITY DEFINER", unreadable],
])("a view with %s", ([clause, expected]) =>
  Effect.gen(function* () {
    const steps = yield* history([[t, view(clause)]]);
    const result = yield* Effect.result(validateDeployment(steps));
    if (expected === true) expect(result._tag).toBe("Success");
    else
      expect(result._tag === "Failure" && result.failure.message).toContain(
        expected,
      );
  }),
);

const leaves = (from: string) =>
  `v has ${from}, and this statement does not say who runs the view.`;
it.effect.each<readonly [string, readonly string[][], true | string]>([
  ["a replacement", [[view(definer)], [again(view(""))]], leaves(definer)],
  ["DROP and CREATE", [[view(none)], [drop, view("")]], leaves(none)],
  ["a later CREATE", [[view(definer)], [drop], [view("")]], leaves(definer)],
  ["INVOKER", [[view(definer)], [again(view(invoker))]], true],
  [
    "nothing after INVOKER",
    [[view(definer)], [again(view(invoker))], [again(view(""))]],
    true,
  ],
  ["nothing before", [[view("")], [again(view(""))]], true],
])("takes a clause away with %s", ([, migrations, expected]) =>
  Effect.gen(function* () {
    const steps = yield* history([[t], ...migrations]);
    // The local copy has no clauses any more, so it needs a check of its own.
    for (const check of [validateDeployment(steps), adaptLocal(steps)]) {
      const result = yield* Effect.result<unknown, Error, never>(check);
      if (expected === true) expect(result._tag).toBe("Success");
      else
        expect(result._tag === "Failure" && result.failure.message).toContain(
          expected,
        );
    }
  }),
);

// system.tables shows the database, and none of these names has quotes there.
it.effect.each(["v", "definer", "as", "sql", "comment"])(
  "reads who runs db.%s",
  (name) =>
    Effect.gen(function* () {
      for (const qualified of ["db." + name, name + ".v", name])
        for (const [clause, runs] of [
          ["", invoker],
          [none + " ", none],
          [definer + " ", definer],
        ])
          for (const columns of ["", "(`x` UInt8) "])
            expect(
              yield* ordinaryParts(
                `CREATE VIEW ${qualified} ${columns}${clause}AS SELECT 1 AS x`,
              ),
            ).toMatchObject({ runs, select: "SELECT 1 AS x" });
    }),
);

const runsAsA =
  "ClickHouse reads t with the rights of a, who needs SELECT there, and everyone who may read the view gets its rows.";
const change = `Who runs v changes from ${invoker} to ${definer}. ${runsAsA}`;
it.effect("says who runs a view, and approves every change of that", () =>
  Effect.gen(function* () {
    const reviewed = Effect.fnUntraced(function* (...migrations: string[][]) {
      const steps = yield* history([[t], ...migrations]);
      const result = yield* validateDeployment(steps);
      return steps.map((step) => ({
        approval: classify(step, result).approval,
        text: review(step, result).warnings.join(" "),
      }));
    });
    // The two ways to change it, and the second one over two migrations.
    const [, , replaced] = yield* reviewed([view("")], [again(view(definer))]);
    expect(replaced).toEqual({
      approval: true,
      text: "Queries that read the view get the new result. " + change,
    });
    for (const migrations of [
      [[drop, view(definer)]],
      [[drop], [view(definer)]],
    ]) {
      const [, , dropped, created] = yield* reviewed([view("")], ...migrations);
      expect(dropped!.approval).toBe(true);
      expect(created!.text).toBe(change);
    }
    // Nobody could read through a view that did not exist.
    expect((yield* reviewed([view(definer)]))[1]).toEqual({
      approval: false,
      text: `v is created with ${definer}. ${runsAsA}`,
    });
    expect((yield* reviewed([view(none)]))[1]!.text).toBe(
      `v is created with ${none}. ClickHouse checks nobody's rights on t, so everyone who may read the view gets its rows.`,
    );
    expect(
      (yield* reviewed([view(definer)], [again(view(invoker))]))[2]!.text,
    ).toContain(
      `Who runs v changes from ${definer} to ${invoker}. Everyone who reads the view needs their own rights on t.`,
    );
    // Another query can show other rows with the same rights.
    expect(
      (yield* reviewed(
        [view(definer)],
        [again(view(definer, " WHERE a = 1"))],
      ))[2]!.text,
    ).toContain(`v keeps ${definer}. ${runsAsA}`);
    expect((yield* reviewed([view(invoker)]))[1]!.text).toBe("");
  }),
);

it.live.each<readonly [string, string, boolean]>([
  ["", "", true],
  [invoker, "", true],
  ["", invoker, true],
  // The user has no effect.
  ["DEFINER = a " + invoker, "", true],
  ["DEFINER = a " + none, none, true],
  [definer, definer, true],
  ["DEFINER = `a` SQL SECURITY DEFINER", definer, true],
  [
    "DEFINER = `a b` SQL SECURITY DEFINER",
    "DEFINER = `a b` SQL SECURITY DEFINER",
    true,
  ],
  [definer, "", false],
  ["", definer, false],
  [none, "", false],
  [invoker, definer, false],
  ["DEFINER = b SQL SECURITY DEFINER", definer, false],
  [none, definer, false],
  // A clause that Clickbox cannot read is never the same as another one.
  ["DEFINER = a@localhost SQL SECURITY DEFINER", definer, false],
  ["DEFINER = `a\\`b` SQL SECURITY DEFINER", "", false],
])("compares a live view with %j and a declared %j", ([live, declared, same]) =>
  Effect.gen(function* () {
    const steps = yield* history([[t, view(declared)]]);
    const expected = yield* reconstruct(steps);
    const found = yield* align(
      expected,
      expected.map((o) =>
        o.name === "v"
          ? {
              ...o,
              sql: `CREATE VIEW v (\`id\` UInt32) ${live && live + " "}AS SELECT id FROM t;`,
            }
          : o,
      ),
      steps,
    );
    expect(differences(expected, found).length).toBe(same ? 0 : 1);
  }).pipe(Effect.provide(platform)),
);

const project = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const root = join(dir, "migrations");
  let count = 0;
  const run = (name: string, options: Options, revert = false) =>
    Effect.map(generate(root, name, options, revert), (result) => ({
      risks: result.risks.join("\n"),
      sql: result.sql.map((sql) => sql.replace(/;$/, "")),
    }));
  // Writes schema/ and generates the change.
  const next = Effect.fnUntraced(function* (
    definitions: readonly string[],
    options: Options = {},
  ) {
    yield* fs.remove(join(dir, "schema"), { recursive: true, force: true });
    yield* fs.makeDirectory(join(dir, "schema"));
    for (const [i, sql] of definitions.entries())
      yield* fs.writeFileString(join(dir, "schema", `${i}.sql`), sql + ";\n");
    return yield* run("step_" + count++, options);
  });
  const revert = Effect.gen(function* () {
    const names = (yield* fs.readDirectory(root)).filter((n) => /^\d/.test(n));
    return yield* run(names.sort().at(-1)!, {}, true);
  });
  return { next, revert };
});

it.live("generates a change of the clause, and never loses it", () =>
  Effect.gen(function* () {
    const p = yield* project;
    yield* p.next([t, view("")]);
    const added = yield* p.next([t, view(definer)]);
    expect(added.sql).toEqual([again(view(definer))]);
    expect(added.risks).toContain(change);
    // schema/ has to say it too.
    const lost = yield* Effect.flip(p.next([t, view("")]));
    expect(String(lost)).toContain(leaves(definer));

    // What Clickbox writes for another reason keeps the clause.
    const typed = view(definer).replace("SELECT id", "SELECT id, a");
    yield* p.next([t, typed]);
    const wider = t.replace("a UInt8", "a UInt32");
    expect((yield* p.next([wider, typed], { rewrite: true })).sql).toEqual([
      "ALTER TABLE t MODIFY COLUMN a UInt32",
      again(typed),
    ]);
    const [other, renamed] = [wider, typed].map((sql) =>
      sql.replace(/(TABLE|FROM) t\b/, "$1 t2"),
    );
    expect(
      (yield* p.next([other!, renamed!], { renameTable: ["t=t2"] })).sql,
    ).toEqual([drop, "RENAME TABLE t TO t2", renamed]);

    const removed = yield* p.next([other!, renamed!.replace(definer, invoker)]);
    expect(removed.sql).toEqual([again(renamed!.replace(definer, invoker))]);
    expect(removed.risks).toContain(
      `Who runs v changes from ${definer} to ${invoker}.`,
    );
    // A revert gives it back, and the next one says that it goes away.
    const back = yield* p.revert;
    expect(back.sql[0]).toContain(definer);
    expect(back.risks).toContain(`from ${invoker} to ${definer}.`);
    expect((yield* p.revert).sql[0]).toContain(invoker);
    // Now schema/ and the migrations agree, with or without the words.
    expect(
      (yield* p.next([other!, renamed!.replace(definer + " ", "")])).sql,
    ).toEqual([]);
  }).pipe(Effect.provide(platform)),
);

it.live("asks for the clause when a dropped view comes back", () =>
  Effect.gen(function* () {
    const p = yield* project;
    yield* p.next([t, view(definer)]);
    yield* p.next([t], { dropView: ["v"] });
    expect(String(yield* Effect.flip(p.next([t, view("")])))).toContain(
      leaves(definer),
    );
    expect((yield* p.next([t, view(invoker)])).sql).toEqual([view(invoker)]);
  }).pipe(Effect.provide(platform)),
);

it.effect.each([none, "SQL SECURITY", "DEFINER = a", "DEFINER"])(
  "refuses a view that ends after %s",
  (clause) =>
    Effect.gen(function* () {
      const steps = yield* history([
        [view(none).replace(" FROM t", ""), drop, "CREATE VIEW v " + clause],
      ]);
      // Not a defect, whichever check comes first.
      yield* adaptLocal(steps).pipe(Effect.ignore);
      const error = yield* Effect.flip(validateDeployment(steps));
      expect(error.message).toContain("0/migration.sql#2");
    }),
);
