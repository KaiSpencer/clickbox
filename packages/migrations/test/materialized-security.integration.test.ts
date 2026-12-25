import { expect, it } from "@effect/vitest";
import { Database } from "@clickbox/core";
import { classifyMigration } from "@clickbox/core/lexer";
import { platform } from "@clickbox/core/platform";
import { Effect, FileSystem, Layer } from "effect";
import { join } from "node:path";
import { align, differences } from "../src/catalog.ts";
import type { Options } from "../src/changes.ts";
import { generate } from "../src/generate.ts";
import { classify } from "../src/model.ts";
import { review } from "../src/review.ts";
import { reconstruct } from "../src/schema.ts";
import { validateDeployment } from "../src/validate.ts";
import { checkDefiners, checkDeployer } from "../src/view-rights.ts";
import { checkStated, lastViews } from "../src/view-security.ts";

const table = (name: string) =>
  `CREATE TABLE ${name} (id UInt32) ENGINE = MergeTree ORDER BY id`;
const tables = ["events", "users", "totals"].map(table);
const a = "DEFINER = a SQL SECURITY DEFINER";
const b = "DEFINER = b SQL SECURITY DEFINER";
const none = "SQL SECURITY NONE";
const current = "DEFINER = CURRENT_USER SQL SECURITY DEFINER";
const append = "REFRESH EVERY 1 DAY APPEND";
const joins = " WHERE id IN (SELECT id FROM users)";
const view = (clause = "", { refresh = "", rest = joins } = {}) =>
  ["CREATE MATERIALIZED VIEW v", refresh, "TO totals", clause]
    .concat(refresh && "EMPTY", "AS SELECT id FROM events" + rest)
    .filter(Boolean)
    .join(" ");
const drop = "DROP VIEW v";

// Each inner list is one migration.
const history = (migrations: readonly (readonly string[])[]) =>
  Effect.forEach(
    [tables, ...migrations].flatMap((statements, m) =>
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

const rights = (user: string, fails: string) =>
  `ClickHouse runs it with the rights of ${user}, who needs SELECT on events, users and INSERT on totals. Without them, ${fails} fail.`;
const inserter =
  "Whoever inserts into events then needs SELECT on users. Without it, their inserts fail.";
it.effect("says who runs a materialized view, and what a change does", () =>
  Effect.gen(function* () {
    const last = Effect.fnUntraced(function* (...migrations: string[][]) {
      const steps = yield* history(migrations);
      const result = yield* validateDeployment(steps);
      const step = steps.at(-1)!;
      return {
        approval: classify(step, result).approval,
        text: review(step, result).warnings.join(" "),
      };
    });
    // In one migration, or over several, and only the DROP asks for approval.
    for (const migrations of [
      [[view(a)], [drop, view()]],
      [[view(a)], [drop], [view()]],
    ])
      expect(yield* last(...migrations)).toEqual({
        approval: false,
        text: `v loses ${a}. ${inserter}`,
      });
    const texts: [string[][], string][] = [
      [[[view()]], ""],
      [[[view()], [drop, view()]], ""],
      [
        [[view(a, { rest: "" })], [drop, view("", { rest: "" })]],
        `v loses ${a}. Its query reads nothing but the inserted rows, so whoever inserts into events needs no other rights.`,
      ],
      // The stored rows of the source need the right too.
      [
        [
          [view(a)],
          [
            drop,
            view("", { rest: " WHERE id IN (SELECT max(id) FROM events)" }),
          ],
        ],
        `v loses ${a}. Whoever inserts into events then needs SELECT on events. Without it, their inserts fail.`,
      ],
      [
        [[view(a)]],
        `v is created with ${a}. ${rights("a", "inserts into events")}`,
      ],
      [
        [[view(a)], [drop, view(a)]],
        `v keeps ${a}. ${rights("a", "inserts into events")}`,
      ],
      [
        [[view(a)], [drop, view(b)]],
        `Who runs v changes from ${a} to ${b}. ${rights("b", "inserts into events")}`,
      ],
      [
        [[view()], [drop, view(none)]],
        `Who runs v changes from no clause to ${none}. ClickHouse checks nobody's rights on events, users and totals.`,
      ],
      ...[current, "SQL SECURITY DEFINER"].map(
        (clause): [string[][], string] => [
          [[view(clause)]],
          `v is created with CURRENT_USER. ${rights("the account that deploys", "inserts into events")}`,
        ],
      ),
      [[[view("", { refresh: append })]], ""],
      [
        [[view(a, { refresh: append })], [drop, view("", { refresh: append })]],
        `Who runs v changes from ${a} to the account that deploys. ${rights("the account that deploys", "its refreshes")}`,
      ],
      ...[
        'DEFINER = "a\\x2db" SQL SECURITY DEFINER',
        "(id) DEFINER = a SQL SECURITY DEFINER",
      ].map((clause): [string[][], string] => [
        [[view(clause)], [drop, view()]],
        `v loses a clause that Clickbox cannot read. ${inserter}`,
      ]),
      [[[view("(id)")], [drop, view()]], ""],
      // Without REFRESH, the server no longer writes a clause.
      [
        [[view("", { refresh: append })], [drop, view()]],
        `v loses the account that deploys. ${inserter}`,
      ],
    ];
    for (const [migrations, text] of texts)
      expect((yield* last(...migrations)).text).toBe(text);
    expect(
      (yield* last([view(b, { refresh: "REFRESH EVERY 1 DAY" })])).text,
    ).toContain(
      "with the rights of b, who needs SELECT, INSERT, CREATE TABLE and DROP TABLE on the whole database,",
    );
  }),
);

const cases: readonly [string, string, string, boolean][] = [
  // Any account can have deployed it, but somebody chose NONE or took it away.
  ["", b, current, true],
  ["", b, "SQL SECURITY DEFINER", true],
  ["", none, current, false],
  ["", "", current, false],
  ["", "", "", true],
  ["", b, "", false],
  ["", b, a, false],
  ["", "DEFINER = `a` SQL SECURITY DEFINER", a, true],
  // A name with escapes is a name. A local replay only has the user default.
  ["", b, 'DEFINER = "de\\x66ault" SQL SECURITY DEFINER', false],
  [
    "",
    "DEFINER = default SQL SECURITY DEFINER",
    'DEFINER = "de\\x66ault" SQL SECURITY DEFINER',
    true,
  ],
  ["", 'DEFINER = "a""b" SQL SECURITY DEFINER', current, true],
  ["", 'DEFINER = "a""b" SQL SECURITY DEFINER', "", false],
  // Another user than a, and ClickHouse writes that one in two ways.
  ["", "DEFINER = a@'localhost' SQL SECURITY DEFINER", a, false],
  ["", "DEFINER = a@'%' SQL SECURITY DEFINER", a, true],
  [
    "",
    "DEFINER = a@'localhost' SQL SECURITY DEFINER",
    "DEFINER = `a@localhost` SQL SECURITY DEFINER",
    true,
  ],
  [append, b, "", true],
  [append, b, current, true],
  [append, none, current, false],
  [append, b, a, false],
  [append, "DEFINER = a@'localhost' SQL SECURITY DEFINER", a, false],
];
it.live.each(cases)(
  "compares a view %s, live with %j, and a declared %j",
  ([refresh, live, declared, same]) =>
    Effect.gen(function* () {
      const steps = yield* history([[view(declared, { refresh })]]);
      const expected = yield* reconstruct(steps);
      const found = yield* align(
        expected,
        expected.map((o) =>
          o.name === "v"
            ? {
                ...o,
                sql: `${view(live, { refresh }).replace("EMPTY ", "").replace("TO totals", "TO totals (`id` UInt32)")};`,
              }
            : o,
        ),
        steps,
      );
      expect(differences(expected, found)).toHaveLength(same ? 0 : 1);
    }).pipe(Effect.provide(platform)),
);

const project = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  let count = 0;
  // Writes schema/ and generates the change.
  const next = Effect.fnUntraced(function* (
    sql: string,
    options: Options = {},
  ) {
    yield* fs.makeDirectory(join(dir, "schema"), { recursive: true });
    yield* fs.writeFileString(
      join(dir, "schema", "all.sql"),
      [...tables, sql].filter(Boolean).join(";\n") + ";\n",
    );
    const result = yield* generate(
      join(dir, "migrations"),
      "step_" + count++,
      { destructive: true, preserve: true, ...options },
      false,
    );
    return {
      risks: result.risks.join("\n"),
      sql: result.sql.map((s) =>
        s.replace(/;$/, "").replace("(`id` UInt32) ", ""),
      ),
    };
  });
  return { next, dir, fs };
});

it.live.each(["", append])(
  "generates a change of the clause of a view %s, and never loses it",
  (refresh) =>
    Effect.gen(function* () {
      const p = yield* project;
      const v = (clause: string) => view(clause, { refresh });
      yield* p.next(v(a));
      const changed = yield* p.next(v(b));
      expect(changed.sql).toEqual([drop, v(b)]);
      expect(changed.risks).toContain(`Who runs v changes from ${a} to ${b}.`);
      const lost = new RegExp(
        `v has ${b}, and its definition in schema/ does not say who runs it.*by hand`,
      );
      expect(String(yield* Effect.flip(p.next(v(""))))).toMatch(lost);
      // Also if it was dropped before.
      yield* p.next("", { dropView: ["v"] });
      expect(String(yield* Effect.flip(p.next(v(""))))).toMatch(lost);
      // Whoever removes it by hand has said it.
      const file = join(p.dir, "migrations", "99990101000000_by_hand");
      yield* p.fs.makeDirectory(file);
      yield* p.fs.writeFileString(join(file, "migration.sql"), v("") + ";\n");
      expect((yield* p.next(v(""))).sql).toEqual([]);
    }).pipe(Effect.provide(platform)),
);

it.effect("remembers the clause of both kinds of a view", () =>
  Effect.gen(function* () {
    const plain = (clause = "") =>
      `CREATE VIEW v ${clause && clause + " "}AS SELECT id FROM events`;
    const lost = Effect.fnUntraced(function* (now: string, ...past: string[]) {
      const before = lastViews(yield* history([past]));
      const desired = yield* history([[now]]);
      return (yield* checkStated(desired, before))?.reason;
    });
    for (const [clause, refresh] of [
      [a, ""],
      [none, ""],
      [current, ""],
      [a, append],
    ])
      expect(
        yield* lost(
          view("", { refresh }),
          view(clause, { refresh }),
          drop,
          plain(),
          drop,
        ),
      ).toContain(`v has ${clause}`);
    expect(yield* lost(plain(), plain(a), drop, view(), drop)).toContain(
      `v has ${a}`,
    );
    // Neither kind says anything about the other one.
    expect(yield* lost(plain(), view(a), drop)).toBeUndefined();
    expect(yield* lost(view(), plain(a), drop)).toBeUndefined();
  }),
);

const escaped = 'DEFINER = "de\\x66ault" SQL SECURITY DEFINER';
const please = "Write the user without escapes, and a type for every column.";
it.effect("says when it cannot read who runs a view, for every change", () =>
  Effect.gen(function* () {
    const other = 'DEFINER = "\\x62" SQL SECURITY DEFINER';
    for (const [before, after] of [
      [escaped, other],
      [escaped, escaped],
      [a, "(id) " + none],
      ["(id) " + a, "(id) " + none],
      ["", "(id) " + a],
    ] as const) {
      const steps = yield* history([[view(before)], [drop, view(after)]]);
      const { security } = yield* validateDeployment(steps);
      expect(security.get(steps.at(-1)!.path)).toEqual({
        text: `Clickbox cannot read who runs v, so it did not check the user's rights. ${please}`,
        changes: true,
      });
    }
  }),
);

it.live("does not generate from a view in schema/ that it cannot read", () =>
  Effect.gen(function* () {
    const p = yield* project;
    const named = "DEFINER = default SQL SECURITY DEFINER";
    const plain = (clause = "") => view(clause, { rest: "" });
    yield* p.next(plain(named));
    for (const clause of ["(id)", "(id) " + named, escaped])
      expect(String(yield* Effect.flip(p.next(plain(clause))))).toContain(
        `v has ${named}, and Clickbox cannot read who runs it in schema/. ${please}`,
      );
    // Only the statement of a dropped view still has its clause.
    const old = lastViews(yield* history([[plain("(id) " + named), drop]]));
    const lost = yield* checkStated(yield* history([[plain()]]), old);
    expect(lost?.reason).toContain(
      "v has a clause that Clickbox cannot read, and its definition in schema/ does not say who runs it.",
    );
    // Without a clause, there is nothing to lose.
    const never = lastViews(yield* history([[plain("(id)")]]));
    expect(
      yield* checkStated(yield* history([[plain("(id)")]]), never),
    ).toBeUndefined();
  }).pipe(Effect.provide(platform)),
);

it.live("keeps CURRENT_USER in what it generates", () =>
  Effect.gen(function* () {
    const p = yield* project;
    yield* p.next(view());
    expect((yield* p.next(view(current))).sql).toEqual([drop, view(current)]);
    // The same in other words.
    expect((yield* p.next(view("SQL SECURITY DEFINER"))).sql).toEqual([]);
    expect(String(yield* Effect.flip(p.next(view())))).toContain(
      `v has ${current}`,
    );
  }).pipe(Effect.provide(platform)),
);

// A server that has the user a, and maybe says whether it adds clauses.
const server = (ignores: string | undefined, users = true) =>
  Layer.succeed(Database)({
    rows: (sql) =>
      sql.includes("system.server_settings") && ignores !== undefined
        ? Effect.succeed([{ value: ignores }])
        : sql.includes("system.users") && users
          ? Effect.succeed([{ name: "a" }])
          : sql.includes("currentUser()")
            ? Effect.succeed([{ result: 0 }])
            : Effect.fail(new Error("denied") as never),
    command: () => Effect.die("unexpected write"),
    append: () => Effect.die("unexpected write"),
    granted: () => Effect.succeed(true),
  });
it.effect.each<readonly [string, string, string | undefined, boolean]>([
  ["", "", "0", false],
  ["", "", "1", true],
  // Nobody knows, so nothing changes.
  ["", "", undefined, true],
  ["", a, "0", true],
  ["", none, "0", true],
  ["", current, "0", true],
  [append, "", "0", true],
])(
  "checks a view %s with %j if the server says %j",
  ([refresh, clause, ignores, passes]) =>
    Effect.gen(function* () {
      const steps = yield* history([[view(clause, { refresh })]]);
      const exit = yield* Effect.exit(
        checkDeployer(steps).pipe(Effect.provide(server(ignores))),
      );
      expect(String(passes ? exit._tag : exit)).toMatch(
        passes
          ? "Success"
          : /v does not say who runs it.*ignore_empty_sql_security_in_create_view_query is off/,
      );
    }),
);
// Every account can read the server setting since ClickHouse 27.1.
it.effect.each<readonly [string, string | undefined, boolean]>([
  ["DEFINER", "0", false],
  ["DEFINER", undefined, false],
  ["DEFINER", "1", true],
  ["INVOKER", "0", true],
])(
  "checks an ordinary view if the account has %s and the server says %j",
  ([uses, ignores, passes]) =>
    Effect.gen(function* () {
      const steps = yield* history([["CREATE VIEW o AS SELECT 1 AS x"]]);
      const db = Layer.succeed(Database)({
        rows: (sql) =>
          sql.includes("system.settings")
            ? Effect.succeed([{ value: uses }])
            : ignores === undefined
              ? Effect.fail(new Error("denied") as never)
              : Effect.succeed([{ value: ignores }]),
        command: () => Effect.die("unexpected write"),
        append: () => Effect.die("unexpected write"),
      });
      const exit = yield* Effect.exit(
        checkDeployer(steps).pipe(Effect.provide(db)),
      );
      expect(String(passes ? exit._tag : exit)).toMatch(
        passes ? "Success" : /o does not say who runs it.*= DEFINER/,
      );
    }),
);
it.effect.each([
  view("DEFINER = b SQL SECURITY DEFINER"),
  view('DEFINER = "\\x62" SQL SECURITY DEFINER'),
  // An unusual column list hides the clause from everything but the parser.
  view("(id) DEFINER = b SQL SECURITY DEFINER"),
])("stops if the user is missing in %s", (sql) =>
  Effect.gen(function* () {
    const steps = yield* history([[sql]]);
    const db = Layer.succeed(Database)({
      rows: (_, params) =>
        Effect.succeed(params?.user === "b" ? [] : [{ name: "other" }]),
      command: () => Effect.die("unexpected write"),
      append: () => Effect.die("unexpected write"),
    });
    const error = yield* Effect.flip(
      checkDefiners(steps).pipe(Effect.provide(db)),
    );
    expect(String(error)).toMatch(/The user b, who has to run v, does not/);
  }),
);
it.effect("does not stop if it cannot see the users", () =>
  Effect.gen(function* () {
    const steps = yield* history([[view(a)]]);
    yield* checkDefiners(steps).pipe(Effect.provide(server("1", false)));
  }),
);
