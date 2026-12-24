import { readFileSync } from "node:fs";
import { expect } from "@effect/vitest";
import { Effect } from "effect";
import { clickboxJson } from "./fixtures.ts";
import {
  baseUrl,
  connect,
  createUsers,
  database,
  emptyProject,
  role,
  serverTests,
} from "./server.ts";
import { userName } from "./setup.ts";

const table = (name: string, columns = "id UInt64, name String") =>
  `CREATE TABLE ${name} (${columns}) ENGINE=MergeTree ORDER BY id`;
const dictionary = (source: string, name = "d") =>
  `CREATE DICTIONARY ${name} (id UInt64, name String) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE '${source}')) LAYOUT(HASHED()) LIFETIME(300)`;
const looks = "id UInt64, x String DEFAULT dictGet('d', 'name', id)";
const view = "CREATE VIEW v AS SELECT dictGet('d', 'name', id) AS x FROM src";

const project = Effect.fnUntraced(function* (...objects: string[]) {
  const p = yield* emptyProject;
  yield* p.fs.remove(p.dir + "/schema", { recursive: true });
  yield* p.fs.remove(p.migrations, { recursive: true, force: true });
  // Other tests have dictionaries with the same name on this server.
  const { url } = createUsers
    ? yield* role(p.url, [
        `ALL ON ${p.database}.*`,
        `ALL ON ${p.journal}`,
        `ALL ON ${p.backfills}`,
        "CREATE DATABASE ON clickbox.*",
      ])
    : p;
  const run = (args: string[], failure?: RegExp) =>
    clickboxJson(
      [...args, p.migrations],
      url,
      failure,
      p.cwd,
    ) as Effect.Effect<any>;
  for (const sql of objects) yield* p.command(sql);
  return {
    ...p,
    run,
    adopt: (tables: string[] = [], failure?: RegExp) =>
      run(
        ["migrate", "adopt", ...tables.flatMap((name) => ["--table", name])],
        failure,
      ),
  };
});

// Creates a dictionary that ClickHouse can load. It connects as its own user, and
// only one without a password works.
const loaded = Effect.fnUntraced(function* (
  p: Effect.Success<ReturnType<typeof project>>,
) {
  const admin = yield* connect(baseUrl());
  const user = userName();
  const query = (sql: string) =>
    Effect.promise(() => admin.command({ query: sql }));
  yield* Effect.acquireRelease(
    query(`CREATE USER ${user} IDENTIFIED WITH no_password`),
    () => query(`DROP USER IF EXISTS ${user}`),
  );
  yield* p.command(`GRANT SELECT ON ${p.database}.src TO ${user}`);
  yield* p.command(dictionary("src").replace("TABLE", `USER '${user}' TABLE`));
});

serverTests("Adopting dictionaries", (it) => {
  it.effect("adopts one with what it reads and what uses it", () =>
    Effect.gen(function* () {
      // By name, a comes before the dictionary that it uses.
      const p = yield* project(
        table("src"),
        dictionary("src"),
        table("a", looks),
        view,
      );
      const { objects, review } = yield* p.adopt();
      expect(objects).toEqual(["src", "d", "a", "v"]);
      expect(review).toContain("Check the definitions of the dictionaries");
      const file = p.dir + "/schema/d.sql";
      expect(readFileSync(file, "utf8")).toMatch(
        /^CREATE DICTIONARY d .*TABLE 'src'/s,
      );
      yield* p.run(["migrate", "check"]);
      expect((yield* p.run(["migrate", "adopt", "--apply"])).recorded).toBe(
        true,
      );
      expect(yield* p.run(["schema", "diff"])).toMatchObject({ changes: [] });

      yield* p.file(
        "schema/d.sql",
        readFileSync(file, "utf8").replace("HASHED", "FLAT"),
      );
      yield* p.run(["migrate", "generate", "flat"]);
      const { confirmation } = yield* p.run(["migrate", "plan"]);
      yield* p.run(["migrate", "apply", "--confirm", confirmation]);
      expect(yield* p.run(["schema", "diff"])).toMatchObject({ changes: [] });
    }),
  );

  it.effect("adopts a default with a constant key", () =>
    Effect.gen(function* () {
      const p = yield* project(table("src"));
      yield* loaded(p);
      yield* p.command(
        table("t", "id UInt64, x String DEFAULT dictGet('d', 'name', 1)"),
      );
      yield* p.adopt();
      yield* p.run(["migrate", "adopt", "--apply"]);
      // An empty database would need the rows.
      const empty = yield* database;
      yield* clickboxJson(
        ["migrate", "plan", p.migrations],
        empty.url,
        /already needs the rows of the dictionary d/,
        p.cwd,
      );
      yield* p.addMigration("next", "ALTER TABLE t ADD COLUMN y UInt8");
      yield* p.run(["migrate", "apply"]);
      expect(yield* p.run(["schema", "diff"])).toMatchObject({ changes: [] });
    }),
  );

  it.effect("says what to select too", () =>
    Effect.gen(function* () {
      const p = yield* project(
        table("src"),
        dictionary("src"),
        table("a", looks),
        view,
      );
      for (const [selected, reason] of [
        [["d"], /d: Include dependency --table src or exclude this dictionary/],
        [["src", "a"], /a: Include dependency --table d or exclude this table/],
        [["src", "v"], /v: Include dependency --table d or exclude this view/],
      ] as const)
        yield* p.adopt([...selected], reason);
      expect((yield* p.adopt(["a", "d", "src"])).objects).toHaveLength(3);
    }),
  );

  it.effect.each([
    ["a view", "CREATE VIEW x AS SELECT * FROM src", /x, which is an ordinary/],
    ["a dictionary", dictionary("src", "x"), /x, which is a dictionary/],
    ["nothing", undefined, /x, which is not a visible table/],
  ] as const)("does not adopt one that reads %s", ([, x, reason]) =>
    Effect.gen(function* () {
      const p = yield* project(
        table("src"),
        ...(x ? [x] : []),
        dictionary("x"),
      );
      yield* p.adopt([], reason);
      expect(yield* p.fs.exists(p.dir + "/schema")).toBe(false);
      expect((yield* p.adopt(["src"])).objects).toEqual(["src"]);
    }),
  );

  it.effect("does not adopt one that reads an external table", () =>
    Effect.gen(function* () {
      const p = yield* project(table("src"), dictionary("src"), table("t"));
      const external = ["schema", "pull", "--external", "--table"];
      yield* p.run([...external, "d"], /Select an unmanaged source table/);
      yield* p.run([...external, "src"]);
      yield* p.adopt(["t", "d"], /src, which is an external table/);
    }),
  );

  it.effect("does not take a table that reads one for a dictionary", () =>
    Effect.gen(function* () {
      const p = yield* project(table("src"));
      yield* loaded(p);
      yield* p.command(
        `CREATE TABLE x (id UInt64, name String) ENGINE=Dictionary('${p.database}.d')`,
      );
      yield* p.adopt([], /x \(table with ENGINE = Dictionary\): Unsupported/);
      expect((yield* p.adopt(["src", "d"])).objects).toEqual(["src", "d"]);
    }),
  );

  it.effect("does not show one that only a target can have", () =>
    Effect.gen(function* () {
      const p = yield* project(table("src"), dictionary("src"));
      const empty = dictionary("src").replace(
        /SOURCE\(.*?\)\)/,
        "SOURCE(NULL())",
      );
      yield* p.adopt();
      yield* p.command(empty.replace("CREATE", "CREATE OR REPLACE"));
      // Nothing comes after the reason, such as the definition. Only a server
      // that is newer than the tested versions adds a warning.
      const refused =
        /"d: This dictionary has inline credentials, [^"{}]* with --table\."\}\s*(?:Clickbox: ClickHouse [\d.]+ is outside the tested range [\d.]+–[\d.]+\. Continuing\.\s*)?$/;
      yield* p.run(["migrate", "adopt", "--apply"], refused);
      yield* p.fs.remove(p.dir + "/schema", { recursive: true });
      yield* p.fs.remove(p.migrations, { recursive: true });
      yield* p.adopt([], refused);
    }),
  );

  it.effect("does not record a baseline with another definition", () =>
    Effect.gen(function* () {
      const p = yield* project(table("src"), dictionary("src"));
      yield* p.adopt();
      yield* p.command(
        dictionary("src")
          .replace("CREATE", "CREATE OR REPLACE")
          .replace("300", "400"),
      );
      yield* p.run(
        ["migrate", "adopt", "--apply"],
        /d: Live definition differs from the baseline/,
      );
      expect(yield* p.rows(`EXISTS TABLE ${p.journal}`)).toEqual([
        { result: 0 },
      ]);
    }),
  );
});
