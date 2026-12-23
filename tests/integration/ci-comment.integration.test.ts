import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect } from "effect";
import { join } from "node:path";
import {
  benchmark,
  cli,
  events,
  first,
  pullRequest,
  read,
  repository,
  second,
} from "./ci-fixture.ts";
import { capture } from "./process.ts";

const typed = { [read]: "SELECT day FROM events" };
const old = "<!-- clickbox:bench -->\n## Clickbox Bench";

it.live("keeps one comment on a pull request up to date", () =>
  Effect.gen(function* () {
    const pr = yield* pullRequest(typed);
    // Only its own comment counts, wherever it is.
    pr.add("<!-- clickbox:ci -->\nforged", "someone");
    for (let i = 1; i < 100; i++) pr.add("Hello", "someone");
    const { writes } = yield* pr.run(0);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatch(/^<!-- clickbox:ci -->\n## Clickbox: 1 thing/);
    expect(writes[0]).toContain("**Changed types:** `queries/read.sql`");
    expect(writes[0]).toContain(
      `\`main@${pr.base.slice(0, 8)}\` → \`${pr.head.slice(0, 8)}\` · ` +
        "[Workflow & artifacts](https://github.com/owner/repo/actions/runs/99)",
    );
    yield* pr.run(0);
    expect(pr.state.comments).toHaveLength(101);

    // None of these may write.
    const silent = Effect.fn(function* (
      args: string[] = [],
      env: NodeJS.ProcessEnv = {},
    ) {
      expect((yield* pr.run(0, args, env)).writes).toEqual([]);
    });
    yield* silent(["--no-comment"]);
    yield* silent(["--base", "main"]);
    yield* silent([], { GITHUB_TOKEN: "" });
    yield* silent([], { GITHUB_ACTOR: "dependabot[bot]" });
    pr.state.head = "0".repeat(40);
    yield* silent();
    pr.state.head = pr.head;
    yield* pr.describe("fork/repo");
    yield* silent();
    yield* pr.describe();
    // The report does not depend on GitHub.
    pr.state.status = 403;
    expect((yield* pr.run(0)).stderr).toContain("pull-requests: write");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("keeps values of queries out of changed types", () =>
  Effect.gen(function* () {
    const tuple = (fields: string) =>
      `SELECT untuple(CAST((1, 2), concat('Tuple(', '${fields}, b Int8)'))) AS t FROM events`;
    const value = (sql: string) => `SELECT ${sql} AS value FROM events`;
    const cases = [
      // A column without an alias is named after its SQL.
      [
        "SELECT concat('private', note) FROM events",
        "column 1 absent → String",
      ],
      [
        "SELECT * FROM (SELECT 1234567) a CROSS JOIN (SELECT 1234567) b",
        "column 2 absent → UInt32",
      ],
      ["SELECT true", "column 1 absent → Bool"],
      // Some names come from a string, also if they look like others.
      [tuple("private Int8"), "column 1 absent → Int8"],
      [tuple("FROM Int8"), "column 1 absent → Int8"],
      [tuple("`id.day` Int8"), "column 1 absent → Int8"],
      [
        tuple("`id.day` Int8") + " WHERE id IN (SELECT (SELECT 1) AS `t.id`)",
        "column 1 absent → Int8",
      ],
      // The query and the schema name these.
      ["SELECT day AS `total`, * FROM events", "column total absent → Date"],
      [
        "SELECT * FROM events JOIN (SELECT id, day FROM events) AS other USING id",
        "column other.day absent → Date",
      ],
      [
        "SELECT (SELECT max(day) FROM events) AS latest",
        "column latest absent →",
      ],
      // Without the table that the query names.
      [
        "SELECT n.number FROM numbers(10) AS n",
        "column number absent → UInt64",
      ],
      // Types can hold values, and ClickHouse can compute their text.
      [value("CAST(1 AS Enum8('private' = 1))"), "→ Enum8(…)`"],
      [
        value("CAST('{}' AS JSON(SKIP `a'b`, SKIP REGEXP 'private'))"),
        "→ JSON(…)`",
      ],
      [value("CAST('{}', concat('JSON(SKIP ', 'private', ')'))"), "→ JSON(…)`"],
      [value("toFixedString('x', toUInt32('912345'))"), "→ FixedString(…)`"],
      [value("CAST(tuple(1) AS Tuple(private Int8))"), "→ Tuple(…)`"],
      [value("CAST(tuple(1), 'Tuple(Intervalprivate Int8)')"), "→ Tuple(…)`"],
      [value("CAST(tuple(1), 'Tuple(UUID Int8)')"), "→ Tuple(…)`"],
      [value("(note, id)"), "→ Tuple(String, UInt32) ("],
      [
        value("CAST(1 AS Nullable(Decimal(9, 2)))"),
        "→ Nullable(Decimal(9, 2)) (string | null)`",
      ],
      [
        value("toDateTime(day, 'Europe/Paris')"),
        "→ DateTime('Europe/Paris') (string)`",
      ],
      [
        "SELECT toString({size:Decimal(9,2)}) AS text",
        "parameter size absent → Decimal(9,2) (string)`",
      ],
      [
        "SELECT toString({size:Nullable( Decimal( 9 ,  2 ) )}) AS text",
        "parameter size absent → Nullable( Decimal( 9 , 2 ) ) (string | null)`",
      ],
      [
        "SELECT toString({at:DateTime64(3,  'UTC')}) AS text",
        "parameter at absent → DateTime64(3, 'UTC') (string)`",
      ],
      [
        "SELECT if({v:Enum8('private' = 1, 'b' = 2)} = 'private', toString(id), id) AS v FROM events",
        "Its columns now use a parameter, so they were not compared.",
        /column size/,
      ],
    ] as const;
    const file = (i: number) => `queries/case${i}.sql`;
    const files = (sql: (i: number) => string) =>
      Object.fromEntries(cases.map((_, i) => [file(i), sql(i)]));
    const pr = yield* pullRequest(
      files((i) => cases[i]![0]),
      files(() => "SELECT size FROM events"),
    );
    const text = (yield* pr.run(0)).writes[0]!;
    for (const [i, [sql, shown, hidden]] of cases.entries()) {
      const [, found] = text.split("`" + file(i) + "`");
      const [section] = found!.split("\n- ");
      expect(section, sql).toContain(shown);
      if (hidden) expect(section, sql).not.toMatch(hidden);
    }
    expect(text).not.toMatch(
      /private|concat|1234567|912345|true|FROM|id\.day|UUID/,
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("says what a new projection and a stored view leave out", () =>
  Effect.gen(function* () {
    const pr = yield* pullRequest(
      {
        [second]:
          "ALTER TABLE events ADD PROJECTION by_day (SELECT * ORDER BY day);\nALTER TABLE events ADD COLUMN extra String;",
      },
      { [first]: events + "\nCREATE VIEW everything AS SELECT * FROM events;" },
    );
    const text = (yield* pr.run(0)).writes[0]!;
    for (const sentence of [
      "The projection covers only rows that are inserted from now on. To build it for the others too, run ALTER TABLE events MATERIALIZE PROJECTION `by_day` afterwards, also in a migration.",
      "DELETE FROM events fails while the table has a projection. To allow it, run ALTER TABLE events MODIFY SETTING `lightweight_mutation_projection_mode` = 'rebuild'",
      "A view with SELECT `*` keeps the columns it was created with.",
    ])
      expect(text).toContain(sentence);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("keeps the SQL of queries out of errors", () =>
  Effect.gen(function* () {
    const pr = yield* pullRequest(typed);
    const summary = join(pr.project, "summary.md");
    for (const [sql, message] of [
      ["SELECT day FROM events WHERE = 'private'", /1:\d+ Syntax error/],
      ["SELECT {v:UInt32 /* private */} AS v", /does not support this query/],
      ["SELECT {v:Enum8($$private$$=1)} AS v", /does not support this query/],
      [
        "SELECT if({v:Enum8('private' = 1, 'b' = 2)} = 'private', gone, id) AS v FROM events",
        /UNKNOWN_IDENTIFIER for some parameter values/,
      ],
    ] as const) {
      yield* pr.write({ [read]: sql });
      const failed = yield* pr.run(1, [], { GITHUB_STEP_SUMMARY: summary });
      expect(failed.writes).toHaveLength(1);
      const text = yield* pr.fs.readFileString(summary);
      yield* pr.fs.remove(summary);
      for (const shown of [failed.writes[0]!, text]) {
        expect(shown).toMatch(message);
        expect(shown).not.toContain("private");
      }
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("only comments when there is something to say", () =>
  Effect.gen(function* () {
    const pr = yield* pullRequest({ "README.md": "Hello" }, benchmark);
    const quiet = yield* pr.run(0);
    expect(quiet.writes).toEqual([]);
    expect(quiet.stdout).toContain("nothing that they use changed");
    // An earlier commit had something.
    pr.add("<!-- clickbox:ci bench -->\nearlier");
    const { writes } = yield* pr.run(0);
    expect(writes).toEqual([expect.stringContaining("no problems found")]);
    // It stops before there is a report, and does not say why in public.
    yield* pr.write({
      "clickbox.config.ts": 'throw Error("private");',
    });
    const stopped = yield* pr.run(2);
    expect(stopped.stderr).not.toBe("");
    expect(stopped.writes).toHaveLength(1);
    expect(stopped.writes[0]).toMatch(
      /^<!-- clickbox:ci bench -->\n## Clickbox: could not check/,
    );
    expect(stopped.writes[0]).not.toContain("private");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("reports the rest when benchmarks cannot run", () =>
  Effect.gen(function* () {
    const pr = yield* pullRequest(typed, benchmark);
    pr.add(old);
    // With another workflow for benchmarks, each has its own comment.
    yield* pr.run(0, ["--skip", "bench"]);
    expect(pr.state.comments.map((c) => c.body.split("\n")[0])).toEqual([
      "<!-- clickbox:bench -->",
      "<!-- clickbox:ci -->",
    ]);
    const bench = capture(process.execPath, [cli, "bench"], pr.project, pr.env);
    yield* bench;
    expect(pr.state.comments[0]!.body).toContain("could not complete");

    // With benchmarks in the report, the other one has nothing to add.
    yield* pr.run(2);
    expect(pr.state.comments.map((c) => c.body.split("\n")[0])).toEqual([
      "<!-- clickbox:bench -->",
      "<!-- clickbox:ci bench -->",
    ]);
    expect(pr.state.comments[0]!.body).toMatch(
      /now part of the Clickbox report/,
    );

    pr.state.comments = [{ ...pr.state.comments[0]!, body: old }];
    const failed = yield* pr.run(2);
    const [running, done] = failed.writes;
    expect(failed.writes).toHaveLength(2);
    expect(running).toContain("**Changed types:** `queries/read.sql`");
    expect(running).toContain("⏳ Running");
    expect(done).toContain("**Changed types:** `queries/read.sql`");
    expect(done).toContain("Benchmarks: `They could not run");
    expect(done).not.toContain("⏳");
    // It took over the comment, so the old command leaves it alone.
    expect(pr.state.comments).toHaveLength(1);
    expect(done).toMatch(/^<!-- clickbox:ci bench -->\n/);
    const count = pr.state.writes.length;
    yield* bench;
    expect(pr.state.writes).toHaveLength(count);

    // Broken SQL would only fail there again.
    yield* pr.write({ [read]: "SELECT gone FROM events" });
    const broken = yield* pr.run(1, ["--json"]);
    expect(broken.writes).toHaveLength(1);
    expect(JSON.parse(broken.stdout)).toMatchObject({
      benchmarks: null,
      unchecked: [{ part: "Benchmarks", failed: false }],
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("writes a workflow and retires the one for benchmarks", () =>
  Effect.gen(function* () {
    const file = ".github/workflows/clickbox.yml";
    const previous = ".github/workflows/clickbox-bench.yml";
    const { fs, project, root, run, write } = yield* repository(
      undefined,
      "app",
    );
    const text = (path: string, parent = root) =>
      fs.readFileString(join(parent, path));
    const init = Effect.fn(function* (...args: string[]) {
      const result = yield* run(["init", ...args]);
      expect(result.status, result.stderr).toBe(0);
      return result.stdout;
    });
    expect(yield* init()).toContain("Created ../" + file);
    const plain = yield* text(file);
    expect(plain).toContain('working-directory: "app"');
    expect(plain).toContain("- run: npx clickbox ci\n");
    expect(plain).not.toContain("upload-artifact");
    expect(yield* init()).toContain("Keeping ../" + file);
    expect(yield* text(file)).toBe(plain);

    // With benchmarks, in a project with its own tsconfig.
    yield* fs.remove(join(root, file));
    yield* write({
      ...benchmark,
      "tsconfig.sql.json": JSON.stringify({
        contentMappers: [{ package: "clickbox-cli", options: {} }],
      }),
      // An example benchmark exists, so this needs no Docker.
      "benchmarks/example.bench.ts": "export default []",
    });
    const bench = yield* capture(
      process.execPath,
      [cli, "bench", "init", "--github"],
      project,
      { DOCKER_HOST: "unix:///does-not-exist" },
    );
    expect(bench.status, bench.stderr).toBe(0);
    const generated = yield* text(previous, project);
    expect(yield* init("-p", "tsconfig.sql.json")).toContain(
      "Removed " + previous,
    );
    expect(yield* fs.exists(join(project, previous))).toBe(false);
    const full = yield* text(file);
    expect(full).toContain(
      "npx clickbox ci -p tsconfig.sql.json --html clickbox-bench.html",
    );
    expect(full).toContain('path: "app/clickbox-bench.html"');

    // An edited one is the user's.
    const edited = generated.replace("npm ci", "pnpm install");
    yield* write({ [previous]: edited });
    expect(yield* init("-p", "tsconfig.sql.json")).toContain(
      "Remove the clickbox bench step from " + previous,
    );
    expect(yield* text(previous, project)).toBe(edited);
    // So is a link, whatever it points to.
    yield* fs.remove(join(project, previous));
    yield* write({ "template.yml": generated });
    yield* fs.symlink(join(project, "template.yml"), join(project, previous));
    expect(yield* init("-p", "tsconfig.sql.json")).toContain(
      "Remove the clickbox bench step",
    );
    expect(yield* text(previous, project)).toBe(generated);
    yield* fs.remove(join(project, previous));
    // And another workflow with this name, which does not replace anything.
    yield* write({ [previous]: generated });
    for (const other of [
      "name: Mine # TODO npx clickbox ci",
      full.replace("--html clickbox-bench.html", "--skip bench"),
    ]) {
      yield* fs.writeFileString(join(root, file), other);
      expect(yield* init("-p", "tsconfig.sql.json")).toContain(
        "Check that it runs npx clickbox ci -p tsconfig.sql.json",
      );
      expect(yield* text(previous, project)).toBe(generated);
      expect(yield* text(file)).toBe(other);
    }
    // The one it wrote does.
    yield* fs.writeFileString(join(root, file), full);
    expect(yield* init("-p", "tsconfig.sql.json")).toContain("Removed");
    expect((yield* run(["init", "--json"])).status).toBe(2);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
