import { readdirSync, readFileSync } from "node:fs";
import { expect } from "@effect/vitest";
import { Effect } from "effect";
import { clickboxJson } from "./fixtures.ts";
import { proxy, type Rule } from "./proxy.ts";
import { createUsers, emptyProject, role, serverTests } from "./server.ts";

const wide = "id UInt64, name String, more String";
const table = (name: string, columns = wide) =>
  `CREATE TABLE ${name} (${columns}) ENGINE=MergeTree ORDER BY id`;
const src = table("src");
const dictionary = (columns = "name String", source = "src", name = "d") =>
  `CREATE DICTIONARY ${name} (id UInt64, ${columns}) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE '${source}')) LAYOUT(HASHED()) LIFETIME(300)`;
const d = dictionary();
const replace = (sql: string) => sql.replace("CREATE", "CREATE OR REPLACE");
const REPLACE = /^CREATE OR REPLACE DICTIONARY/;
const t = table("t", "id UInt64, x String DEFAULT dictGet('d', 'name', id)");
const both = "name String, more String DEFAULT 'x'";
// The read of what has each name.
const IDS = /if\(engine='Dictionary', toString\(uuid\)/;

const project = Effect.fnUntraced(function* (...migrations: string[]) {
  const p = yield* emptyProject;
  yield* p.fs.remove(p.dir + "/schema", { recursive: true });
  // Other tests have dictionaries with the same name on this server.
  const { url } = createUsers
    ? yield* role(p.url, [
        `ALL ON ${p.database}.*`,
        `ALL ON ${p.journal}`,
        `ALL ON ${p.backfills}`,
        "CREATE DATABASE ON clickbox.*",
      ])
    : p;
  const run = (args: string[], failure?: RegExp, on = url) =>
    clickboxJson(
      [...args, p.migrations],
      on,
      failure,
      p.cwd,
    ) as Effect.Effect<any>;
  yield* p.addMigration("first", migrations.join(";\n"));
  yield* run(["migrate", "apply"]);
  // Previews, then confirms on another address.
  const schema = Effect.fnUntraced(function* (
    args: string[],
    failure?: RegExp,
    on = url,
    between: Effect.Effect<unknown, unknown> = Effect.void,
  ) {
    const { sql, risks, confirmation } = yield* run(["schema", ...args]);
    yield* between;
    const result = yield* run(
      ["schema", ...args, "--confirm", confirmation],
      failure,
      on,
    );
    return { ...result, sql: sql as string[], risks: risks.join("\n") };
  });
  return {
    ...p,
    url,
    run,
    schema,
    uuid: Effect.map(
      p.rows(
        "SELECT toString(uuid) AS uuid FROM system.tables WHERE database = currentDatabase() AND name = 'd'",
      ),
      (rows) => (rows as { uuid: string }[])[0]?.uuid,
    ),
    files: () => readdirSync(p.migrations).filter((name) => /^\d/.test(name)),
    clean: Effect.gen(function* () {
      expect(yield* run(["migrate", "status"])).toMatchObject({ pending: 0 });
      expect(yield* run(["schema", "diff"])).toMatchObject({ changes: [] });
    }),
  };
});

// Runs the changes when request number `n` that matches arrives.
const during = Effect.fnUntraced(function* (
  p: Effect.Success<ReturnType<typeof project>>,
  match: RegExp,
  n: number,
  changes: readonly string[],
  run: (url: string) => Effect.Effect<unknown, unknown>,
) {
  const arrived = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let count = 0;
  const hold: Rule = {
    match: (r) => match.test(r.sql) && ++count === n,
    fault: {
      holdRequest: () => {
        arrived.resolve();
        return gate.promise;
      },
    },
  };
  const slow = yield* proxy(p.url, { rules: [hold] });
  yield* Effect.all(
    [
      run(slow.url),
      Effect.gen(function* () {
        yield* Effect.promise(() => arrived.promise);
        for (const change of changes) yield* p.command(change);
        gate.resolve();
      }),
    ],
    { concurrency: 2 },
  );
  return slow;
});

serverTests("Dictionaries that somebody changed", (it) => {
  it.effect("accepts what somebody changed, created again or dropped", () =>
    Effect.gen(function* () {
      const p = yield* project(src, d, t);
      yield* p.command(replace(dictionary(both)).replace("300", "400"));
      const seen = yield* proxy(p.url, {});
      const { sql, path } = yield* p.schema(["accept"], undefined, seen.url);
      expect(sql).toEqual([expect.stringMatching(REPLACE)]);
      expect(readFileSync(path, "utf8")).toMatch(/`more` String.*MAX 400/s);
      expect(seen.sent(/DICTIONARY d/)).toEqual([]);
      yield* p.clean;

      yield* p.command("ALTER TABLE t DROP COLUMN x");
      yield* p.command("DROP DICTIONARY d");
      const drop = ["accept", "--allow-destructive"];
      yield* p.run(["schema", ...drop], /Specify --drop-dictionary/);
      const dropped = yield* p.schema([...drop, "--drop-dictionary", "d"]);
      expect(dropped.sql.join()).toMatch(/DROP COLUMN x.*DROP DICTIONARY d/s);
      yield* p.clean;
    }),
  );

  it.effect.each([
    [
      "that lacks a used attribute",
      [dictionary("more String")],
      /Dictionary d is used by .*t\.x, and the new definition has no attribute name/,
    ],
    [
      "that reads an unknown table",
      [table("extra"), dictionary(undefined, "extra")],
      /can only read a table that an earlier migration creates, and extra is not one/,
    ],
    [
      "that reads a view",
      [
        "CREATE VIEW extra AS SELECT * FROM src",
        dictionary(undefined, "extra"),
      ],
      /extra is not one/,
    ],
  ] as const)("does not accept one %s", ([, changes, reason]) =>
    Effect.gen(function* () {
      const p = yield* project(src, d, t);
      for (const sql of changes)
        yield* p.command(/DICTIONARY/.test(sql) ? replace(sql) : sql);
      yield* p.run(["schema", "accept"], reason);
      expect(p.files()).toHaveLength(1);
    }),
  );

  it.effect("leaves a table with its name alone", () =>
    Effect.gen(function* () {
      const p = yield* project(src, d);
      yield* p.command("DROP DICTIONARY d");
      yield* p.command(table("d"));
      yield* p.command("INSERT INTO d VALUES (1, 'a', 'b')");
      for (const action of ["accept", "restore"])
        yield* p.run(
          ["schema", action, "--drop-dictionary", "d"],
          /define a dictionary with this name, but the target has a table/,
        );
      expect(yield* p.rows("SELECT name FROM d")).toEqual([{ name: "a" }]);
    }),
  );

  it.effect.each([
    [1, /while Clickbox read it\. Preview again/, 1],
    [2, /Nothing was written\. Preview again/, 1],
    [3, /Nothing was recorded\. Delete \S+ and preview again/, 2],
  ] as const)(
    "does not accept one that changes before step %i",
    ([n, reason, files]) =>
      Effect.gen(function* () {
        const p = yield* project(src, d);
        yield* p.command(replace(dictionary(both)));
        const { confirmation } = yield* p.run(["schema", "accept"]);
        yield* during(
          p,
          IDS,
          n,
          [replace(d).replace("HASHED", "FLAT")],
          (url) =>
            p.run(["schema", "accept", "--confirm", confirmation], reason, url),
        );
        expect(p.files()).toHaveLength(files);
        expect(
          yield* p.rows(
            `SELECT phase FROM ${p.journal} WHERE database_name = currentDatabase() AND phase = 'accepted'`,
          ),
        ).toEqual([]);
      }),
  );

  it.effect("does not accept a drop after a table takes the name", () =>
    Effect.gen(function* () {
      const p = yield* project(src, d);
      yield* p.command("DROP DICTIONARY d");
      const args = ["schema", "accept", "--drop-dictionary", "d"];
      const { confirmation } = yield* p.run(args);
      yield* during(p, IDS, 2, [table("d")], (url) =>
        p.run(
          [...args, "--confirm", confirmation],
          /Nothing was written\. Preview again/,
          url,
        ),
      );
      expect(p.files()).toHaveLength(1);
    }),
  );

  it.effect("restores a dictionary, alone and with its table", () =>
    Effect.gen(function* () {
      const p = yield* project(src, d, t);
      yield* p.command(replace(d).replace("300", "400"));
      const old = yield* p.uuid;
      const changed = yield* p.schema(["restore"]);
      expect(changed.sql).toEqual([expect.stringMatching(REPLACE)]);
      expect(changed.risks).toContain("has to load the dictionary again");
      expect(yield* p.uuid).not.toBe(old);
      yield* p.clean;

      yield* p.command("ALTER TABLE src ADD COLUMN extra String");
      yield* p.command(replace(dictionary(`${both}, extra String`)));
      const args = ["restore", "--allow-destructive"];
      expect((yield* p.schema(args)).sql).toEqual([
        expect.stringMatching(REPLACE),
        "ALTER TABLE src DROP COLUMN extra;",
      ]);
      yield* p.clean;

      yield* p.command("ALTER TABLE t DROP COLUMN x");
      yield* p.command("DROP DICTIONARY d");
      expect((yield* p.schema(["restore"])).sql).toEqual([
        expect.stringMatching(/^CREATE DICTIONARY d/),
        expect.stringMatching(/^ALTER TABLE t ADD COLUMN x/),
      ]);
      yield* p.clean;
    }),
  );

  it.effect("does not restore over one that reads an unknown table", () =>
    Effect.gen(function* () {
      const p = yield* project(src, d, t);
      yield* p.command(table("extra"));
      yield* p.command(replace(dictionary(undefined, "extra")));
      yield* p.run(
        ["schema", "restore"],
        /reads a table that your migrations do not have.*CREATE OR REPLACE DICTIONARY d .*TABLE 'src'/s,
      );
    }),
  );

  it.effect("pushes tables and dictionaries of schema/ in order", () =>
    Effect.gen(function* () {
      const p = yield* project(src, d);
      const e = dictionary(undefined, undefined, "e");
      const files = Effect.fnUntraced(function* (...sql: string[]) {
        yield* p.fs.remove(p.dir + "/schema", { recursive: true, force: true });
        yield* p.fs.makeDirectory(p.dir + "/schema");
        for (const [i, text] of sql.entries())
          yield* p.file(`schema/${i}.sql`, text);
      });
      const more = table("src", wide + ", extra String");
      const all = dictionary("name String, extra String");
      const used = t.replace("'name'", "'extra'");
      yield* files(used, e, all, more);
      expect((yield* p.schema(["push"])).sql).toEqual([
        "ALTER TABLE src ADD COLUMN extra String;",
        expect.stringMatching(REPLACE),
        expect.stringMatching(/^CREATE TABLE t/),
        expect.stringMatching(/^CREATE DICTIONARY e/),
      ]);
      // No migration or file has e and t now, so nothing touches them.
      yield* files(more, all);
      expect((yield* p.run(["schema", "push"])).sql).toEqual([]);
      yield* files(more);
      const drop = ["push", "--allow-destructive"];
      yield* p.run(["schema", ...drop], /schema\/ has no file for it/);
      const named = [...drop, "--drop-dictionary", "d"];
      yield* p.run(["schema", ...named], /t uses d\. Without the dictionary/);
      yield* p.command("DROP TABLE t SYNC");
      const { sql } = yield* p.schema(named);
      expect(sql).toEqual(["DROP DICTIONARY d;"]);
      expect(yield* p.rows("EXISTS DICTIONARY e")).toEqual([{ result: 1 }]);
    }),
  );

  it.effect("pushes a use that it creates before it removes the rest", () =>
    Effect.gen(function* () {
      const p = yield* project(src, dictionary(both));
      yield* p.fs.makeDirectory(p.dir + "/schema");
      const v = "CREATE VIEW v AS SELECT dictGet('d', 'name', id) AS x FROM t";
      for (const [i, sql] of [src, d, t, v].entries())
        yield* p.file(`schema/${i}.sql`, sql);
      expect((yield* p.schema(["push"])).sql).toEqual([
        expect.stringMatching(/^CREATE TABLE t/),
        expect.stringMatching(/^CREATE VIEW v/),
        expect.stringMatching(REPLACE),
      ]);
    }),
  );

  // Restoring it takes the attribute `more` away.
  const using = `CREATE TABLE other (id UInt64, x String DEFAULT dictGet('d', 'more', id)) ENGINE=MergeTree ORDER BY id`;
  it.effect("does not restore over a use outside the migrations", () =>
    Effect.gen(function* () {
      const p = yield* project(src, d);
      yield* p.command(replace(dictionary(both)));
      yield* p.command(using);
      yield* p.run(["schema", "restore"], /other uses d\. The new definition/);
      yield* p.command("DROP TABLE other SYNC");
      const other = dictionary(undefined, undefined, "other");
      yield* p.command(other);
      // Its name stays the same, so only its UUID shows that it is another one.
      yield* p.schema(
        ["restore"],
        /Stale approval/,
        p.url,
        p.command(replace(other)),
      );
      const listed = yield* p.run(["schema", "restore"]);
      expect(listed.risks.join()).toContain(
        `No migration created these dictionaries: ${p.database}.other. `,
      );
      yield* p.command("DROP DICTIONARY other");
      const { confirmation } = yield* p.run(["schema", "restore"]);
      const confirm = ["schema", "restore", "--confirm", confirmation];
      // The preview is checked again, and then something changes before it is sent.
      for (const [match, n, changes, reason] of [
        [/\(\?i\)dict/, 2, [using], /other uses d.*was not sent/s],
        [
          /AND name=\{target:String\}/,
          1,
          [replace(dictionary(both))],
          /d is not the dictionary that was planned.*was not sent/s,
        ],
      ] as const) {
        const slow = yield* during(p, match, n, changes, (url) =>
          p.run(confirm, reason, url),
        );
        yield* p.command("DROP TABLE IF EXISTS other SYNC");
        expect(slow.sent(REPLACE)).toEqual([]);
      }
    }),
  );

  // The view v is in the migrations, and somebody replaces it during the run.
  const lookup = (call: string) =>
    `CREATE VIEW v AS SELECT ${call} AS x FROM src`;
  const plain = lookup("dictGet('d', 'name', id)");
  const broken = replace(lookup("dictGet('d', 'more', id)"));
  const complex = d
    .replace("id UInt64", "id String")
    .replace("HASHED", "COMPLEX_KEY_HASHED");
  const REFUSED =
    /The definition of v is not the approved one any more, and it can use d\..*was not sent/s;
  it.effect.each([
    ["apply", "a broken view", dictionary(both), plain, broken],
    [
      "apply",
      "a view that reads it as a table",
      dictionary(both),
      plain,
      "CREATE OR REPLACE VIEW v AS SELECT more FROM d",
    ],
    ["restore", "a broken view", dictionary(both), plain, broken],
    ["push", "a broken view", dictionary(both), plain, broken],
    [
      "restore",
      "another key",
      complex,
      "CREATE VIEW v AS SELECT id FROM src",
      replace(lookup("dictGet('d', 'name', toString(id))")),
    ],
  ] as const)("%s stops before it leaves %s", ([action, , live, view, other]) =>
    Effect.gen(function* () {
      const apply = action === "apply";
      // For apply and push, the target still agrees with the migrations.
      const p = yield* project(src, action === "restore" ? d : live, view);
      if (apply) yield* p.addMigration("next", replace(d));
      else if (action === "restore") yield* p.command(replace(live));
      else {
        yield* p.fs.makeDirectory(p.dir + "/schema");
        for (const [i, sql] of [src, d, view].entries())
          yield* p.file(`schema/${i}.sql`, sql);
      }
      const command = apply ? ["migrate", "apply"] : ["schema", action];
      const { confirmation } = yield* p.run(
        apply ? ["migrate", "plan"] : command,
      );
      const args = [...command, "--confirm", confirmation];
      const slow = yield* during(p, /\(\?i\)dict/, 2, [other], (url) =>
        p.run(args, REFUSED, url),
      );
      expect(slow.sent(REPLACE)).toEqual([]);
    }),
  );

  // toStartOfMonth returns Date32 on this target, and Date in local replay.
  const month =
    "SELECT dictGet('d', 'name', id) AS x, toStartOfMonth(ts) AS m, n FROM t";
  const stamped = table("t", "id UInt64, ts DateTime64(3), n UInt8");
  const extended = Effect.gen(function* () {
    const p = yield* project(src, dictionary(both), stamped);
    yield* p.command(
      `ALTER USER ${new URL(p.url).username} SETTINGS enable_extended_results_for_datetime_functions = 1`,
    );
    yield* p.addMigration("view", "CREATE VIEW v AS " + month);
    yield* p.run(["migrate", "apply"]);
    return p;
  });
  it.effect.skipIf(!createUsers)(
    "applies next to a view with other types than in replay",
    () =>
      Effect.gen(function* () {
        const p = yield* extended;
        // The last statement gives v the new type of n.
        yield* p.addMigration(
          "next",
          [
            "ALTER TABLE t MODIFY COLUMN n UInt16",
            replace(d),
            "CREATE OR REPLACE VIEW v AS " + month,
          ].join(";\n"),
        );
        const { confirmation } = yield* p.run(["migrate", "plan"]);
        yield* p.run(["migrate", "apply", "--confirm", confirmation]);
        yield* p.clean;
      }),
  );
  it.effect.skipIf(!createUsers)(
    "restores and pushes next to a view with other types than in replay",
    () =>
      Effect.gen(function* () {
        const p = yield* extended;
        const nullable = "name String, more Nullable(String) DEFAULT 'x'";
        yield* p.command(replace(dictionary(nullable)));
        expect((yield* p.schema(["restore"])).sql).toEqual([
          expect.stringMatching(REPLACE),
        ]);
        yield* p.clean;

        yield* p.fs.makeDirectory(p.dir + "/schema");
        const all = [src, d, stamped, "CREATE VIEW v AS " + month];
        for (const [i, sql] of all.entries())
          yield* p.file(`schema/${i}.sql`, sql);
        expect((yield* p.schema(["push"])).sql).toEqual([
          expect.stringMatching(REPLACE),
        ]);
      }),
  );

  // The columns of v are older than what it reads, and the migration repairs it.
  const outdated = Effect.gen(function* () {
    const w = "CREATE VIEW w AS SELECT id, n FROM src";
    const v = "CREATE VIEW v AS SELECT dictGet('d', 'name', id) AS x, n FROM w";
    const p = yield* project(
      table("src", wide + ", n UInt32"),
      dictionary(both),
      w,
      v,
    );
    const apply = Effect.gen(function* () {
      const { confirmation } = yield* p.run(["migrate", "plan"]);
      yield* p.run(["migrate", "apply", "--confirm", confirmation]);
    });
    yield* p.addMigration("again", replace(w) + " WHERE n > 0");
    yield* apply;
    yield* p.command(replace(v).replace("v AS", "v (x String, n UInt8) AS"));
    return { ...p, apply, repair: replace(v) };
  });
  it.effect("replaces one before it repairs an outdated view", () =>
    Effect.gen(function* () {
      const p = yield* outdated;
      yield* p.addMigration("next", [replace(d), p.repair].join(";\n"));
      yield* p.apply;
      yield* p.clean;
    }),
  );
  it.effect("stops if a view changes after the same run repaired it", () =>
    Effect.gen(function* () {
      const p = yield* outdated;
      yield* p.addMigration("next", [p.repair, replace(d)].join(";\n"));
      const { confirmation } = yield* p.run(["migrate", "plan"]);
      const other = "CREATE OR REPLACE VIEW v AS SELECT more FROM d";
      const slow = yield* during(p, /\(\?i\)dict/, 2, [other], (url) =>
        p.run(["migrate", "apply", "--confirm", confirmation], REFUSED, url),
      );
      expect(slow.sent(/^CREATE OR REPLACE VIEW v/)).toHaveLength(1);
      expect(slow.sent(REPLACE)).toEqual([]);
    }),
  );

  it.effect.each(["apply", "restore", "push"] as const)(
    "%s replaces one after it changes what uses it",
    (action) =>
      Effect.gen(function* () {
        const next = [
          t.replace(") ENGINE", ", y String) ENGINE"),
          lookup("dictGet('d', 'name', id)"),
        ] as const;
        const old = [t, lookup("dictGet('d', 'more', id)")] as const;
        const p = yield* action === "restore"
          ? project(src, d, ...next)
          : project(src, dictionary(both), ...old);
        const statements = [
          "ALTER TABLE t ADD COLUMN y String",
          replace(next[1]),
          replace(d),
        ];
        if (action === "apply") {
          yield* p.addMigration("next", statements.join(";\n"));
          const { confirmation } = yield* p.run(["migrate", "plan"]);
          yield* p.run(["migrate", "apply", "--confirm", confirmation]);
          yield* p.clean;
          return;
        }
        if (action === "restore") {
          yield* p.command(replace(dictionary(both)));
          yield* p.command("ALTER TABLE t DROP COLUMN y");
          yield* p.command(replace(old[1]));
        } else {
          yield* p.fs.makeDirectory(p.dir + "/schema");
          for (const [i, sql] of [src, d, ...next].entries())
            yield* p.file(`schema/${i}.sql`, sql);
        }
        const { sql } = yield* p.schema([action]);
        expect(sql[0]).toMatch(/^DROP VIEW v|^ALTER TABLE t ADD COLUMN y/);
        expect(sql.at(-1)).toMatch(REPLACE);
        expect(yield* p.run(["schema", action])).toMatchObject({ sql: [] });
      }),
  );

  it.effect("does not drop one that a changed view reads as a table", () =>
    Effect.gen(function* () {
      const p = yield* project(src, d, "CREATE VIEW v AS SELECT id FROM src");
      yield* p.addMigration("next", "DROP DICTIONARY d");
      const { confirmation } = yield* p.run(["migrate", "plan"]);
      const other = "CREATE OR REPLACE VIEW v AS SELECT id FROM d";
      const slow = yield* during(p, /\(\?i\)dict/, 2, [other], (url) =>
        p.run(["migrate", "apply", "--confirm", confirmation], REFUSED, url),
      );
      expect(slow.sent(/^DROP DICTIONARY/)).toEqual([]);
    }),
  );

  it.effect.each([
    ["after the last check", REPLACE, 1, broken],
    // This one has nothing to do with d.
    [
      "and does not use it",
      /\(\?i\)dict/,
      2,
      "CREATE OR REPLACE VIEW v AS SELECT name FROM src",
    ],
  ] as const)("reports a view that changes %s", ([, match, n, other]) =>
    Effect.gen(function* () {
      const p = yield* project(src, dictionary(both), plain);
      yield* p.addMigration("next", replace(d));
      const { confirmation } = yield* p.run(["migrate", "plan"]);
      const slow = yield* during(p, match, n, [other], (url) =>
        p.run(
          ["migrate", "apply", "--confirm", confirmation],
          /Target verification failed after apply/,
          url,
        ),
      );
      expect(slow.sent(REPLACE)).toHaveLength(1);
      yield* p.run(["schema", "diff"], /"name":"v"/);
    }),
  );

  it.effect("never sends a statement twice, and says what ran", () =>
    Effect.gen(function* () {
      const p = yield* project(src, d);
      const all = replace(dictionary(`${both}, extra String`));
      yield* p.command("ALTER TABLE src ADD COLUMN extra String");
      yield* p.command(all);
      const args = ["restore", "--allow-destructive"];
      const lost = yield* proxy(p.url, {
        rules: [{ match: REPLACE, fault: "loseResponse" }],
      });
      yield* p.schema(
        args,
        /response was lost.*does not send it again.*It would then replace whatever dictionary has this name.*No later statement was sent/s,
        lost.url,
      );
      expect(lost.sent(REPLACE)).toHaveLength(1);
      expect(lost.sent(/DROP COLUMN/)).toEqual([]);
      // It ran, so only the column is left.
      expect((yield* p.run(["schema", ...args])).sql).toHaveLength(1);

      yield* p.command(all);
      const failing = yield* proxy(p.url, {
        rules: [
          {
            match: /DROP COLUMN/,
            fault: {
              status: 500,
              body: "Code: 241. DB::Exception: Memory limit (total) exceeded. (MEMORY_LIMIT_EXCEEDED)",
            },
          },
        ],
      });
      yield* p.schema(
        args,
        /MEMORY_LIMIT_EXCEEDED.*Of 2 statements, the first 1 ran/s,
        failing.url,
      );
      yield* p.schema(args);
      yield* p.clean;
    }),
  );
});
