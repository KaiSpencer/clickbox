import { query } from "clickbox";
import { expect } from "vitest";
import { Effect } from "effect";
import { execFileSync, spawnSync } from "node:child_process";
import { basename, dirname, join } from "node:path";
import { sourceHash } from "../packages/mapper/src/source-hash.ts";
import { columns, untaggedColumns } from "../packages/cli/src/insights/log.ts";
import { cli } from "./fixtures.ts";
import {
  baseUrl,
  connect,
  createUsers,
  database,
  emptyProject,
  role,
  serverTests,
} from "./server.ts";

const secret = "customer-4711";

const project = Effect.gen(function* () {
  const base = yield* emptyProject;
  const admin = yield* connect(baseUrl());
  const app = yield* connect(base.url);
  yield* base.command(
    "CREATE TABLE people (id UInt64, name String) ENGINE=MergeTree ORDER BY id",
  );
  yield* base.command(
    "INSERT INTO people SELECT number, toString(number) FROM numbers(100000)",
  );
  yield* base.fs.makeDirectory(join(base.dir, "queries"));
  const start = (args: string[] = [], url = base.url) => {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [cli, "insights", ...args],
      {
        cwd: base.cwd,
        encoding: "utf8",
        env: { ...process.env, CLICKBOX_URL: url },
      },
    );
    return { status, stdout, stderr };
  };
  return {
    ...base,
    admin,
    app,
    start,
    flush: Effect.promise(() =>
      admin.command({ query: "SYSTEM FLUSH LOGS query_log" }),
    ),
    // Runs a file the way an import does.
    use: Effect.fn(function* (path: string, sql: string, runs: number) {
      yield* base.file(path, sql);
      const file = query(
        { compiled: sql, sourceHash: sourceHash(sql) },
        { name: "String" },
        { joinUseNulls: false },
      );
      for (let i = 0; i < runs; i++)
        yield* Effect.promise(() => file.run(app, { name: secret }));
    }),
    // An account that may read what the command needs and nothing else.
    account: role(base.url, [
      `SELECT(${columns.join(", ")}) ON system.query_log`,
    ]),
  };
});

// Matches every row, because ClickHouse remembers granules without a match.
const big = "SELECT count() AS n FROM people WHERE name != {name:String}\n";
const small = "SELECT id FROM people WHERE name = {name:String} AND id < 10\n";

serverTests("clickbox insights", (it) => {
  it.effect.skipIf(!createUsers)(
    "ranks files for an account that cannot see SQL text",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        yield* p.use("queries/small.sql", small, 5);
        yield* p.use("queries/big.sql", big, 2);
        yield* p.file("queries/unused.sql", "SELECT 1 AS one\n");
        // Close to the tag, but not one that Clickbox made.
        const id = crypto.randomUUID();
        for (const suffix of ["", "-", "-dashboard", `-${id}-2`])
          yield* Effect.promise(() =>
            p.app.query({
              query: "SELECT 1",
              query_id: `clickbox-${sourceHash(small)}${suffix || id}`,
            }),
          );
        yield* p.flush;
        const { url, name, password } = yield* p.account;

        const json = p.start(["--json", "--by", "rows"], url);
        expect(json.status, json.stdout + json.stderr).toBe(0);
        const found = JSON.parse(json.stdout);
        expect(found).toMatchObject({
          version: 1,
          host: new URL(p.url).host,
          database: p.database,
          cluster: null,
          complete: true,
          since: "7d",
          by: "rows",
          limits: { time: true, memory: true, threads: true },
          queries: [
            {
              files: ["queries/big.sql"],
              runs: 2,
              failed: 0,
              readRows: 200000,
            },
            { files: ["queries/small.sql"], runs: 5, failed: 0 },
          ],
          omitted: 0,
          unused: ["queries/unused.sql"],
        });
        expect(found.queries[0].versions).toMatchObject([
          { hash: sourceHash(big), current: true, runs: 2 },
        ]);
        expect(found.untagged.runs).toBeGreaterThan(0);

        // The cluster that every server defines, with only itself.
        const cluster = ["--json", "--by", "rows", "--cluster", "default"];
        expect(
          JSON.parse(p.start(cluster, url).stdout).error.message,
        ).toContain("GRANT READ ON REMOTE TO <account>");
        yield* Effect.promise(() =>
          p.admin.command({ query: `GRANT READ ON REMOTE TO ${name}` }),
        );
        const all = p.start(cluster, url);
        expect(all.status, all.stdout + all.stderr).toBe(0);
        expect(JSON.parse(all.stdout)).toMatchObject({
          cluster: "default",
          complete: true,
          database: p.database,
          servers: found.servers,
          queries: [
            { files: ["queries/big.sql"], runs: 2, readRows: 200000 },
            { files: ["queries/small.sql"], runs: 5 },
          ],
        });

        const text = p.start(["--by", "rows", "--limit", "1"], url);
        expect(text.status).toBe(0);
        expect(text.stdout).toMatch(/^queries\/big\.sql +2 +0 .* 200K /m);
        expect(text.stdout).toContain("1 more query.");
        expect(text.stdout).toContain("Read from one server, ");
        for (const output of [json, text, all])
          for (const hidden of [secret, name, password])
            expect(output.stdout + output.stderr).not.toContain(hidden);

        // Runs that fail before and while they run both count.
        const broken = "SELECT throwIf(number = 1) AS x FROM numbers(2)\n";
        yield* p.file("queries/broken.sql", broken);
        for (const sql of [broken, "SELECT missing FROM people"])
          yield* Effect.promise(() =>
            expect(
              p.app.query({
                query: sql,
                query_id: `clickbox-${sourceHash(broken)}-${crypto.randomUUID()}`,
              }),
            ).rejects.toThrow(),
          );
        yield* p.flush;
        expect(
          JSON.parse(p.start(["--json"], url).stdout).queries,
        ).toContainEqual(
          expect.objectContaining({
            files: ["queries/broken.sql"],
            runs: 2,
            failed: 2,
          }),
        );

        // An edited file is a new version.
        yield* p.file("queries/big.sql", big + "-- edited\n");
        const edited = p.start(["--by", "rows"], url);
        expect(edited.stdout).toContain(
          sourceHash(big) + " (not in your checkout's history)",
        );
        expect(edited.stdout).toContain(
          "1 query is not in your checkout's history. Pull, or check out",
        );
      }),
  );

  it.effect.skipIf(!createUsers)(
    "lists untagged queries for an account that cannot see SQL text",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        yield* p.use("queries/small.sql", small, 1);
        const { url, name, password } = yield* p.account;
        const inApp = (query: string) =>
          Effect.promise(() => p.app.command({ query }));
        for (const sql of [
          "CREATE TABLE names (id UInt64) ENGINE=MergeTree ORDER BY id",
          "CREATE MATERIALIZED VIEW copies ENGINE=MergeTree ORDER BY id AS SELECT id FROM people",
          "INSERT INTO people SELECT number, 'customer-4711' FROM numbers(3)",
        ])
          yield* inApp(sql);
        // One query with three values, and one that cannot start.
        for (const value of [secret, "b", "c"])
          yield* inApp(
            `INSERT INTO names SELECT id FROM people WHERE name = '${value}' /* ${secret} */`,
          );
        yield* Effect.promise(() =>
          expect(
            p.app.query({ query: `SELECT '${secret}' FROM missing_table` }),
          ).rejects.toThrow(),
        );
        yield* p.flush;

        // Today's grants are enough without the option, and it names the rest.
        expect(p.start([], url).status).toBe(0);
        const grant = (what: string) =>
          Effect.promise(() =>
            p.admin.command({ query: `GRANT ${what} TO ${name}` }),
          );
        const refused = p.start(["--untagged"], url);
        expect(refused.status).toBe(2);
        expect(refused.stderr).toContain(
          `GRANT SELECT(${untaggedColumns.join(", ")}) ON system.query_log TO <account>`,
        );
        yield* grant("SELECT(query_kind, tables) ON system.query_log");
        // It can see this one, but not read it.
        yield* grant("SHOW COLUMNS ON system.query_log");
        expect(p.start(["--untagged"], url).stderr).toContain(
          "\n  GRANT SELECT(normalized_query_hash) ON system.query_log TO <account>\n",
        );
        yield* grant("SELECT(normalized_query_hash) ON system.query_log");
        yield* grant("READ ON REMOTE");

        // A limit on sorting must not cut the list short without a word.
        const limit = Effect.fnUntraced(function* (settings: string) {
          yield* Effect.promise(() =>
            p.admin.command({
              query: `ALTER USER ${name} SETTINGS ${settings}`,
            }),
          );
        });
        const sorting =
          "max_rows_to_sort = 1, sort_overflow_mode = 'break', max_block_size = 1";
        yield* limit(sorting);
        expect(p.start(["--untagged"], url).stderr).toContain("than allowed");
        expect(p.start([], url).status).toBe(0);
        yield* limit(sorting + ", readonly = 1");
        expect(p.start(["--untagged"], url).stdout).toContain(
          "let ClickHouse stop early",
        );
        expect(p.start([], url).stdout).not.toContain("stop early");
        yield* limit("NONE");

        for (const cluster of [[], ["--cluster", "default"]]) {
          const args = ["--untagged", "--limit", "100", ...cluster];
          const json = p.start(["--json", ...args], url);
          expect(json.status, json.stdout + json.stderr).toBe(0);
          const { untagged, queries } = JSON.parse(json.stdout);
          expect(queries).toMatchObject([{ files: ["queries/small.sql"] }]);
          expect(untagged.omitted).toBe(0);
          const sum = untagged.queries.reduce(
            (runs: number, q: { runs: number }) => runs + q.runs,
            0,
          );
          expect(sum).toBe(untagged.runs);
          const own = (table: string) => `${p.database}.${table}`;
          expect(untagged.queries).toContainEqual(
            expect.objectContaining({
              hash: expect.stringMatching(/^\d+$/),
              kind: "Insert",
              tables: [own("names"), own("people")],
              runs: 3,
              failed: 0,
            }),
          );
          // Without the inner table of the materialized view.
          expect(untagged.queries).toContainEqual(
            expect.objectContaining({
              kind: "Insert",
              tables: expect.toSatisfy(
                (tables: string[]) =>
                  tables.includes("numbers()") &&
                  tables.includes(own("people")) &&
                  !tables.some((table) => table.includes(".inner")),
              ),
            }),
          );
          expect(untagged.queries).toContainEqual(
            expect.objectContaining({ tables: [], runs: 1, failed: 1 }),
          );
          const text = p.start(args, url);
          expect(text.stdout).toMatch(/^\d+ +Insert +names, people +3 +0 /m);
          for (const { stdout, stderr } of [json, text])
            for (const hidden of [secret, name, password])
              expect(stdout + stderr).not.toContain(hidden);

          // The statement in docs/insights.md.
          const [{ hash }] = untagged.queries.filter(
            (q: { kind: string; runs: number }) =>
              q.kind === "Insert" && q.runs === 3,
          );
          const found = yield* Effect.promise(async () => {
            const result = await p.admin.query({
              query: `SELECT event_time, user, normalizeQuery(query) AS text
                FROM system.query_log
                WHERE event_date >= today() - 7
                  AND normalized_query_hash = ${hash}
                ORDER BY event_time DESC
                LIMIT 1`,
              format: "JSONEachRow",
            });
            return result.json<{ text: string }>();
          });
          expect(found[0]!.text).toContain("INSERT INTO names SELECT id");
          expect(found[0]!.text).not.toContain(secret);
        }
      }),
  );

  it.effect.skipIf(!createUsers)(
    "tries an index on sample data and changes nothing",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        const { url, name } = yield* p.account;
        const admin = (query: string) =>
          Effect.promise(() => p.admin.command({ query }));
        const users = (index = "") =>
          // A byte that is not UTF-8 must not stop a trial.
          `CREATE TABLE users (id UInt64, created DateTime, userEmail String, state Enum8('open' = 1, 'closed' = 2), note String DEFAULT '\\xFF'${index}) ENGINE = MergeTree ORDER BY id`;
        // The trials run for real, but their times would vary by chance.
        yield* p.file(
          "times.cjs",
          `const { parse } = JSON;
JSON.parse = (...args) => {
  const value = parse(...args);
  const [, side] = /^trial-\\d+-(\\w+)-/.exec(value?.query_id) ?? [];
  if (side) value.ms = side === "baseline" ? 100 : 10;
  return value;
};
`,
        );
        const options = process.env.NODE_OPTIONS;
        process.env.NODE_OPTIONS = `${options ?? ""} --require=${join(p.dir, "times.cjs")}`;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (options === undefined) delete process.env.NODE_OPTIONS;
            else process.env.NODE_OPTIONS = options;
          }),
        );
        const byEmail =
          "SELECT count() FROM users WHERE userEmail = {email:String}\n";
        yield* p.file("queries/user.sql", byEmail);
        yield* p.file("schema/users.sql", users() + ";\n");
        yield* p.command(users());
        const events = yield* p.fs.readFileString(
          join(p.dir, "schema/events.sql"),
        );
        yield* p.addMigration("events", events.replace(";", ""));
        yield* p.addMigration("users", users());
        yield* p.command(
          "INSERT INTO users SELECT number, now(), toString(number), 1, '' FROM numbers(200000)",
        );
        const log = (runs: number, rows: number, sql = byEmail) =>
          admin(
            `INSERT INTO system.query_log (type, event_date, event_time,
                query_duration_ms, query_id, current_database,
                is_initial_query, read_rows)
              SELECT 'QueryFinish', today(), now() - 60, 50,
                'clickbox-${sourceHash(sql)}-' || toString(generateUUIDv4(number)),
                '${p.database}', 1, ${rows} FROM numbers(${runs})`,
          );
        const suggest = (...args: string[]) => {
          const { status, stdout, stderr } = p.start(
            ["queries/user.sql", "--suggest", "--json", ...args],
            url,
          );
          expect(status, stdout + stderr).toBe(0);
          return JSON.parse(stdout).suggestion;
        };
        const files = p.fs.readDirectory(p.dir, { recursive: true });
        const untouched = yield* files;
        yield* log(10, 200_000);
        expect(suggest()).toMatchObject({
          result: "unknown",
          message: expect.stringContaining("ran 10 times in the last 7d"),
        });
        yield* log(10, 200_000);
        expect(suggest().message).toContain(
          `GRANT SHOW COLUMNS ON ${p.database}.* TO <account>`,
        );
        yield* admin(`GRANT SHOW COLUMNS ON ${p.database}.* TO ${name}`);
        expect(suggest()).toMatchObject({
          result: "unknown",
          table: "users",
          message: expect.stringContaining("No benchmark runs this file"),
        });
        expect(yield* files).toEqual(untouched);

        // Benchmarks are code of the project, which needs no database address.
        yield* p.fs.makeDirectory(join(p.dir, "benchmarks"));
        yield* p.file(
          "env.ts",
          "export const address = process.env.CLICKBOX_URL;\n",
        );
        const settings = join(p.dir, "clickbox.config.ts");
        yield* p.file(
          "clickbox.config.ts",
          'import "./env.ts";\n' + (yield* p.fs.readFileString(settings)),
        );
        const sample = (rows: number, options = "") =>
          p.file(
            "benchmarks/users.bench.ts",
            `import query from "../queries/user.sql";
import { address } from "../env.ts";
if (process.env.CLICKBOX_URL || address) throw new Error("address");
export default [
  { table: "users", source: "./users.sql", rows: ${rows} },
  { name: "User", query${options}, params: {
    get email() { return process.env.CLICKBOX_URL ?? "u123@example.com"; },
  } },
];
`,
          );
        yield* p.file(
          "benchmarks/users.sql",
          "SELECT number, toDateTime('2026-01-01', 'UTC') + number, concat('u', toString(cityHash64(number)), '@example.com'), if(number < 100, 'open', 'closed'), 'note' FROM numbers({offset:UInt64}, {size:UInt64})\n",
        );
        yield* sample(1000);
        expect(suggest()).toMatchObject({
          result: "unknown",
          index: null,
          message: expect.stringContaining("sample data has 1,000 rows"),
        });
        yield* sample(500_000, ', results: "ignore"');
        expect(suggest()).toMatchObject({
          result: "unknown",
          message: expect.stringContaining('"User" has `results: "ignore"`'),
        });
        yield* sample(500_000);
        // The migration for the index would have to hold this too.
        yield* p.file(
          "schema/users.sql",
          users().replace("DateTime,", "DateTime DEFAULT now(),") + ";\n",
        );
        expect(suggest()).toMatchObject({
          result: "unknown",
          message: expect.stringContaining("npx clickbox migrate check migrat"),
        });
        yield* p.file("schema/users.sql", users() + ";\n");
        const definition =
          "INDEX userEmail_bloom userEmail TYPE bloom_filter GRANULARITY 1";
        const before = yield* files;
        const found = suggest();
        expect(found, found.message).toMatchObject({
          result: "index",
          table: "users",
          index: definition,
          migration: `ALTER TABLE users ADD ${definition};`,
          trial: {
            samples: [
              { table: "users", file: "benchmarks/users.sql", rows: 500_000 },
            ],
            benchmarks: [
              {
                name: "User",
                own: true,
                params: { email: "u123@example.com" },
                rows: { before: 500_000 },
              },
            ],
          },
        });
        const [{ granules }] = found.trial.benchmarks;
        expect(granules.selected).toBeLessThan(granules.total / 2);
        expect(found.message).toContain(
          "migrate generate users_useremail_index migrations`",
        );
        const text = p.start(["queries/user.sql", "--suggest"], url);
        expect(text.stdout).toMatch(
          /^User +email = "u123@example\.com" +\d+ → \d+ +500,000 → \d+ +100 ms → 10 ms$/m,
        );
        expect(text.stdout).toContain("benchmarks/users.sql (500,000 rows)");
        expect(text.stderr).not.toContain("address");

        expect(yield* files).toEqual(before);

        // The key already finds the rows for this value.
        const byId = "SELECT userEmail FROM users WHERE id = {id:UInt64}\n";
        yield* p.file("queries/id.sql", byId);
        yield* p.file(
          "benchmarks/id.bench.ts",
          `import query from "../queries/id.sql";
export default [{ name: "Id", query, params: { id: "123456" } }];
`,
        );
        yield* log(20, 200_000, byId);
        const suggestFor = (file: string) => {
          const { status, stdout, stderr } = p.start(
            [file, "--suggest", "--json"],
            url,
          );
          expect(status, stdout + stderr).toBe(0);
          return JSON.parse(stdout).suggestion;
        };
        const served = suggestFor("queries/id.sql");
        expect(served).toMatchObject({
          result: "none",
          message: expect.stringContaining("INDEX id_bloom"),
        });
        expect(
          served.trial.benchmarks.find((b: { own: boolean }) => b.own).rows
            .before,
        ).toBeLessThan(10_000);
        yield* p.fs.remove(join(p.dir, "benchmarks/id.bench.ts"));

        // None of these stops before the trial.
        const plain = "(id UInt64, name String) ENGINE = MergeTree";
        for (const [table, ddl, note, more] of [
          ["nokey", plain + " ORDER BY tuple()", "", ""],
          [
            "parts",
            plain.replace(")", ", INDEX i id TYPE minmax GRANULARITY 1)") +
              " PARTITION BY id % 2 ORDER BY tuple()",
            "",
            "",
          ],
          [
            "silenced",
            plain + " ORDER BY id",
            "-- clickbox-ignore sorting-key: small\n",
            "",
          ],
          [
            "pages",
            plain + " ORDER BY id",
            "",
            " AND id > {a:UInt64} AND id < {b:UInt64} AND id != {c:UInt64} ORDER BY id LIMIT {n:UInt64} OFFSET {o:UInt64}",
          ],
        ] as const) {
          const sql = `${note}SELECT id FROM ${table} WHERE name = {name:String}${more}\n`;
          yield* p.file(`queries/${table}.sql`, sql);
          yield* p.file(
            `schema/${table}.sql`,
            `CREATE TABLE ${table} ${ddl};\n`,
          );
          yield* p.command(`CREATE TABLE ${table} ${ddl}`);
          yield* p.addMigration(table, `CREATE TABLE ${table} ${ddl}`);
          yield* p.command(
            `INSERT INTO ${table} SELECT number, '' FROM numbers(200000)`,
          );
          yield* log(20, 200_000, sql);
          expect(suggestFor(`queries/${table}.sql`).message, table).toContain(
            "No benchmark runs this file",
          );
        }
        // The application matches an Enum by name, not by number. Nearly all
        // rows are closed, so an index cannot help.
        const byState =
          "SELECT count() FROM users WHERE state = {state:Enum('closed', 'open')}\n";
        yield* p.file("queries/state.sql", byState);
        yield* p.file(
          "benchmarks/state.bench.ts",
          `import query from "../queries/state.sql";
export default [{ name: "State", query, params: { state: "closed" } }];
`,
        );
        // 0.29 * 100 is just under 29.
        yield* log(20, 58_000, byState);
        const small = p.start(["queries/state.sql", "--suggest"], url);
        expect(small.stdout).toContain("One run reads 29% of users on average");
        // Together with these, 64% on average.
        yield* log(20, 200_000, byState);
        const state = p.start(
          ["queries/state.sql", "--suggest", "--json"],
          url,
        );
        expect(state.status, state.stdout + state.stderr).toBe(0);
        expect(JSON.parse(state.stdout).suggestion).toMatchObject({
          result: "none",
          message: expect.stringContaining("INDEX state_bloom"),
        });
        yield* p.fs.remove(join(p.dir, "benchmarks/state.bench.ts"));

        // A table without a key, a silenced warning, a value that is read more
        // than once, and an index whose trial fails.
        const byAmount =
          "-- clickbox-ignore sorting-key\nSELECT count() FROM orders WHERE id >= 0 AND amount > {least:Decimal(18, 2)}\n";
        const orders =
          "CREATE TABLE orders (id UInt64, amount Decimal(18, 2), day Date, INDEX id_mm id TYPE minmax GRANULARITY 1) ENGINE = MergeTree PARTITION BY id % 2 ORDER BY tuple()";
        yield* p.file("queries/orders.sql", byAmount);
        yield* p.file("schema/orders.sql", orders + ";\n");
        yield* p.command(orders);
        yield* p.addMigration("orders", orders);
        yield* p.command(
          "INSERT INTO orders SELECT number, number, today() FROM numbers(200000)",
        );
        yield* p.file(
          "benchmarks/orders.sql",
          "SELECT number, number, today() FROM numbers({offset:UInt64}, {size:UInt64}) WHERE throwIf((SELECT count() FROM system.data_skipping_indices WHERE name = 'id_minmax') > 0) = 0\n",
        );
        yield* p.file(
          "benchmarks/orders.bench.ts",
          `import query from "../queries/orders.sql";
let least = 499_000;
export default [
  { table: "orders", source: "./orders.sql", rows: 500_000 },
  { name: "Orders", query, params: { get least() { return String(least++); } } },
];
`,
        );
        yield* log(20, 200_000, byAmount);
        const unkeyed = p.start(
          ["queries/orders.sql", "--suggest", "--json"],
          url,
        );
        expect(unkeyed.status, unkeyed.stdout + unkeyed.stderr).toBe(0);
        // The SQL of the trial that failed is not part of the output.
        expect(unkeyed.stdout + unkeyed.stderr).not.toContain("throwIf");
        const { suggestion } = JSON.parse(unkeyed.stdout);
        expect(suggestion, suggestion.message).toMatchObject({
          result: "index",
          index: "INDEX amount_minmax amount TYPE minmax GRANULARITY 1",
        });
        const [shown] = suggestion.trial.benchmarks.filter(
          (b: { own: boolean }) => b.own,
        );
        expect(Number(shown.params.least)).toBeLessThan(499_010);
        // The change would not apply on top of what the server has.
        yield* p.command("ALTER TABLE orders MODIFY COLUMN day Date32");
        expect(suggestFor("queries/orders.sql")).toMatchObject({
          result: "unknown",
          message: expect.stringContaining("The day column of orders on"),
        });
        yield* p.fs.remove(join(p.dir, "benchmarks/orders.bench.ts"));

        // Without schema/, the statement goes into a new migration.
        // Another schema for the analysis does not change what is compared.
        yield* p.file("other.sql", users().replace("BY id", "BY userEmail"));
        process.env.CLICKBOX_SCHEMA = join(p.dir, "other.sql");
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => delete process.env.CLICKBOX_SCHEMA),
        );
        const schema = join(p.dir, "schema");
        yield* p.fs.rename(schema, schema + "-off");
        expect(suggest()).toMatchObject({
          result: "index",
          migration: found.migration,
          message: expect.stringMatching(
            /migrate create users_useremail_index migrations` and put this in the file it creates\.\n {2}ALTER TABLE users ADD INDEX/,
          ),
        });
        yield* p.fs.rename(schema + "-off", schema);

        // From another directory, the printed command still finds the project.
        const parent = dirname(p.dir);
        const at = basename(p.dir);
        const elsewhere = (...args: string[]) =>
          spawnSync(process.execPath, [cli, ...args], {
            cwd: parent,
            encoding: "utf8",
            env: { ...process.env, CLICKBOX_URL: url },
          });
        delete process.env.CLICKBOX_SCHEMA;
        const other = elsewhere(
          "insights",
          at + "/queries/user.sql",
          "--suggest",
          "-p",
          at,
        );
        expect(other.status, other.stdout + other.stderr).toBe(0);
        const [, command] = /npx clickbox (migrate generate [^`]*)/.exec(
          other.stdout,
        )!;
        yield* p.file("schema/users.sql", users(", " + definition) + ";\n");
        const generated = elsewhere(...command!.split(" "));
        expect(generated.status, generated.stdout + generated.stderr).toBe(0);
        const written = (yield* p.fs.readDirectory(p.migrations)).find((name) =>
          name.endsWith("_users_useremail_index"),
        );
        const change = yield* p.fs.readFileString(
          join(p.migrations, written!, "migration.sql"),
        );
        expect(change.match(/^(?:ALTER|CREATE) .*/gm)).toEqual([
          expect.stringContaining("ADD INDEX userEmail_bloom"),
        ]);

        // 200,000 rows are few granules here.
        yield* p.command("RENAME TABLE users TO kept");
        yield* p.command(users() + " SETTINGS index_granularity = 32768");
        yield* p.command("INSERT INTO users SELECT * FROM kept");
        expect(suggest()).toMatchObject({
          result: "none",
          message: expect.stringContaining("fewer than 327,680 (10 granules)"),
        });
        yield* p.command("DROP TABLE users");
        yield* p.command("RENAME TABLE kept TO users");

        // The project is ahead of the server.
        expect(suggest()).toMatchObject({
          result: "unknown",
          message: expect.stringContaining(
            "The indexes of users on the server",
          ),
        });
        // Both have the index, so another one adds nothing.
        yield* p.command("ALTER TABLE users ADD " + definition);
        expect(suggest()).toMatchObject({
          result: "none",
          message: expect.stringContaining("INDEX userEmail_bloom_2"),
        });

        yield* p.flush;
        const kinds = yield* Effect.promise(async () => {
          const result = await p.admin.query({
            query: `SELECT DISTINCT query_kind AS kind, has(tables, '${p.database}.users') AS reads
              FROM system.query_log WHERE user = '${name}' AND event_date >= today() - 1`,
            format: "JSONEachRow",
          });
          return result.json<{ kind: string; reads: number }>();
        });
        expect(kinds).toEqual([{ kind: "Select", reads: 0 }]);
      }),
    120_000,
  );

  it.effect.skipIf(!createUsers)(
    "sends only SELECTs, limited wherever the account allows it",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        yield* p.use("queries/small.sql", small, 1);
        yield* p.flush;
        const { url, name } = yield* p.account;
        const other = yield* p.account;
        for (const [readonly, limited] of [
          [0, true],
          [2, true],
          [1, false],
        ] as const) {
          yield* Effect.promise(() =>
            p.admin.command({
              query: `ALTER USER ${name} SETTINGS readonly=${readonly}`,
            }),
          );
          const { status, stdout, stderr } = p.start(
            ["--json"],
            // Neither may reach the server or turn on driver logs.
            url +
              "?ch_max_threads=4&clickhouse_setting_max_threads=4&compression_response=1&log_level=TRACE",
          );
          expect(status, stdout + stderr).toBe(0);
          const found = JSON.parse(stdout);
          expect(found.queries).toMatchObject([
            { files: ["queries/small.sql"] },
          ]);
          expect(found.limits).toEqual({
            time: limited,
            memory: limited,
            threads: limited,
          });
          expect(
            found.notes.join("\n").includes("on: time, memory, threads."),
          ).toBe(!limited);
        }
        yield* p.flush;
        // Settings that change how JSON looks, or cut a result short.
        for (const [extra, partial] of [
          [
            "output_format_json_named_tuples_as_objects=0, output_format_json_quote_64bit_floats=1, output_format_json_quote_64bit_integers=1, output_format_json_array_of_rows=1, empty_result_for_aggregation_by_empty_set=1, session_timezone='Pacific/Kiritimati'",
            false,
          ],
          ["max_rows_to_group_by=1, group_by_overflow_mode='any'", true],
        ] as const)
          for (const readonly of [1, 2]) {
            yield* Effect.promise(() =>
              p.admin.command({
                query: `ALTER USER ${other.name} SETTINGS readonly=${readonly}, ${extra}`,
              }),
            );
            const { status, stdout } = p.start(
              ["--json", "--since", "1h"],
              other.url,
            );
            const found = JSON.parse(stdout);
            if (partial && readonly === 2) {
              expect(status).toBe(2);
              expect(found.error.message).toContain("than allowed");
              continue;
            }
            expect(status, stdout).toBe(0);
            expect(found.notes.join("\n").includes("stop early")).toBe(partial);
            if (partial) continue;
            expect(found.queries).toMatchObject([
              { files: ["queries/small.sql"], runs: 1 },
            ]);
            expect(typeof found.untagged.totalMs).toBe("number");
            // A new one, because the check itself is logged there too.
            const idle = yield* database;
            const unused = new URL(other.url);
            unused.pathname = "/" + idle.name;
            const empty = p.start([], unused.href);
            expect(empty.stdout, empty.stderr).toContain(
              "The log has no queries",
            );
          }
        // One refused setting does not cost the others, and the output tells
        // which limits really applied.
        const own = "max_execution_time=9, max_memory_usage=500000000";
        for (const [settings, threads] of [
          [`readonly=1, ${own}, max_result_rows=1`, false],
          [`readonly=1, ${own}, max_threads=1`, true],
          ["readonly=0, max_threads=8 MIN 8", false],
          ["readonly=0 MAX 0", true],
          [
            "readonly=2, max_threads=1 MAX 1, max_execution_time=9 MAX 9, max_memory_usage=0 MAX 2000000000",
            true,
          ],
        ] as const) {
          yield* Effect.promise(() =>
            p.admin.command({
              query: `ALTER USER ${other.name} SETTINGS ${settings}`,
            }),
          );
          const { stdout } = p.start(["--json"], other.url);
          expect(JSON.parse(stdout).limits, settings + stdout).toEqual({
            time: true,
            memory: true,
            threads,
          });
        }
        yield* p.flush;
        const log = yield* Effect.promise(async () => {
          const result = await p.admin.query({
            query: `SELECT query_kind AS kind,
                has(columns, 'system.query_log.query_id') AS reads,
                Settings['max_execution_time'] AS seconds,
                Settings['readonly'] AS readonly,
                Settings['max_threads'] AS threads, user
              FROM system.query_log
              WHERE event_date >= today() - 1 AND type = 'QueryFinish'
                AND user IN ({name:String}, {other:String})
              ORDER BY event_time_microseconds`,
            query_params: { name, other: other.name },
            format: "JSONEachRow",
          });
          return result.json<{
            kind: string;
            reads: number;
            seconds: string;
            readonly: string;
            threads: string;
            user: string;
          }>();
        });
        expect(new Set(log.map((row) => row.kind))).toEqual(
          new Set(["Select"]),
        );
        expect(
          log
            .filter((row) => row.reads && row.user === name)
            .map((row) => [row.readonly, row.seconds]),
        ).toEqual([
          ["1", "20"],
          ["2", "20"],
          ["1", ""],
        ]);
        expect(
          log.findLast((row) => row.reads && row.user === other.name),
        ).toMatchObject({ readonly: "2", seconds: "9", threads: "1" });
      }),
  );

  it.effect.skipIf(!createUsers)(
    "joins the versions of a file and compares it with the period before",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        const { url } = yield* p.account;
        const git = (...args: string[]) =>
          execFileSync("git", args, { cwd: p.dir, stdio: "ignore" });
        git("init", "-q");
        git("config", "user.name", "Test");
        git("config", "user.email", "test@example.com");
        git("config", "commit.gpgsign", "false");
        const versions = [1, 2, 3].map(
          (n) => `SELECT id, ${n} AS version FROM people\n`,
        );
        for (const sql of versions) {
          yield* p.file("queries/people.sql", sql);
          git("add", "-A");
          git("commit", "-q", "-m", "x");
        }
        const at = Math.floor(Date.now() / 1000);
        const hour = 3600;
        // ClickHouse lets an administrator add entries to its log.
        const log = (
          sql: string,
          hoursAgo: number,
          runs: number,
          ms: number,
          tagged = true,
        ) =>
          Effect.promise(() =>
            p.admin.command({
              query: `INSERT INTO system.query_log (type, event_date, event_time,
                  query_duration_ms, query_id, current_database,
                  is_initial_query, read_rows)
                SELECT 'QueryFinish', toDate(event_time), toDateTime({at:UInt32}) AS event_time,
                  {ms:UInt64}, {tag:String} || toString(generateUUIDv4(number)),
                  {name:String}, 1, 100 FROM numbers({runs:UInt64})`,
              query_params: {
                at: at - hoursAgo * hour,
                ms,
                tag: !tagged ? "other-" : `clickbox-${sourceHash(sql)}-`,
                name: p.database,
                runs,
              },
            }),
          );
        const [first, second, third] = versions as [string, string, string];
        // Older than both periods, so the log covers them.
        yield* log(first, 24 * 40, 1, 1);
        yield* log(second, 24 * 10, 50, 100);
        yield* log(third, 24 * 3, 50, 150);

        const read = (...args: string[]) => {
          const { status, stdout, stderr } = p.start(["--json", ...args], url);
          expect(status, stdout + stderr).toBe(0);
          return JSON.parse(stdout);
        };
        const found = read();
        expect(found.compared).toBe(true);
        expect(found.queries).toHaveLength(1);
        expect(found.queries[0]).toMatchObject({
          files: ["queries/people.sql"],
          deleted: [],
          runs: 50,
          totalMs: 7500,
          previous: { runs: 50, totalMs: 5000 },
          versions: [
            { hash: sourceHash(third), current: true, runs: 50 },
            { hash: sourceHash(second), current: false, runs: 0 },
          ],
        });
        expect(found.queries[0].change).toBeCloseTo(0.5);
        expect(Date.parse(found.queries[0].newVersionSince)).toBe(
          (at - 24 * 3 * hour) * 1000,
        );
        const text = p.start([], url).stdout;
        expect(text).toContain("Time per run vs previous 7d");
        expect(text).toMatch(/ \+50% \(new version 3 days ago\)$/m);

        // Each setting that keeps queries out of the log, as the server itself
        // reports it.
        const filtered = yield* p.account;
        const profile = filtered.name + "_profile";
        const change = (query: string) =>
          Effect.promise(() => p.admin.command({ query }));
        yield* Effect.acquireRelease(
          change(
            `CREATE SETTINGS PROFILE ${profile} SETTINGS log_queries_probability = 0.5`,
          ),
          () => change(`DROP SETTINGS PROFILE ${profile}`),
        );
        const sample = "may log only a sample of this account's queries";
        for (const [settings, note] of [
          ["NONE", undefined],
          ["log_queries_probability = 1", undefined],
          ["log_queries = 1", undefined],
          ["log_queries_probability = 0.5", sample],
          ["log_queries_probability = 0.5, readonly = 1", sample],
          [`PROFILE ${profile}`, sample],
          ["log_queries_probability = 0", sample],
          // It cannot tell these from a sample.
          ["log_queries = 1, log_queries_probability = 1", sample],
          ["log_queries = 0", "Query logging is off for this account"],
          [
            "log_queries = 0, log_queries_probability = 0.5",
            "Query logging is off for this account",
          ],
          ["log_queries_min_query_duration_ms = 50", "take at least 50 ms"],
          [
            "log_queries_min_type = 'EXCEPTION_WHILE_PROCESSING'",
            "logs only this account's failed queries",
          ],
        ] as const) {
          yield* change(`ALTER USER ${filtered.name} SETTINGS ${settings}`);
          // More than once, because a sample is random.
          for (let i = 0; i < (note === sample ? 3 : 1); i++) {
            const { stdout } = p.start(["--json"], filtered.url);
            const { notes, queries } = JSON.parse(stdout);
            const about = notes.filter(
              (text: string) =>
                /this account('s|\.)/.test(text) && !text.includes("limit"),
            );
            expect(about, settings).toEqual(
              note ? [expect.stringContaining(note)] : [],
            );
            expect(queries[0].change, settings).toBeCloseTo(0.5);
            expect(queries[0].newVersionSince === null, settings).toBe(
              note !== undefined && !note.startsWith("Query logging"),
            );
          }
        }

        // A rollback to a version from before both periods is not new.
        yield* log(first, 24, 50, 100);
        const back = read().queries[0];
        expect(back.versions.map((v: { hash: string }) => v.hash)).toEqual(
          [first, third, second].map(sourceHash),
        );
        expect(Date.parse(back.newVersionSince)).toBe(
          (at - 24 * 3 * hour) * 1000,
        );
        const one = p.start(["queries/people.sql"], url).stdout;
        expect(one).toMatch(
          new RegExp(`^${sourceHash(third)} \\(current\\) +20`, "m"),
        );
        expect(one).toMatch(new RegExp(`^${sourceHash(first)} +20`, "m"));
        expect(p.start(["queries/none.sql"], url).stderr).toContain(
          "error CB3001 queries/none.sql is not a SQL file of this project",
        );

        // The log does not go back two years.
        expect(read("--since", "366d")).toMatchObject({
          compared: false,
          queries: [{ previous: null, change: null, newVersionSince: null }],
        });

        // Two files had the same text, and only one of them still has it.
        const shared = "SELECT name FROM people\n";
        yield* p.file("queries/kept.sql", shared);
        yield* p.file("queries/edited.sql", shared);
        git("add", "-A");
        git("commit", "-q", "-m", "x");
        yield* p.file("queries/edited.sql", "SELECT 'edited' AS name\n");
        yield* log(shared, 24 * 5, 20, 1);
        const both = read();
        expect(both.queries[1].files).toEqual([
          "queries/edited.sql",
          "queries/kept.sql",
        ]);
        expect(both.unused).toEqual([]);

        // This setting makes empty aggregates null instead of 0.
        const nulls = yield* p.account;
        yield* Effect.promise(() =>
          p.admin.command({
            query: `ALTER USER ${nulls.name} SETTINGS aggregate_functions_null_for_empty=1`,
          }),
        );
        const { stdout: asNull } = p.start(["--json"], nulls.url);
        expect(JSON.parse(asNull).queries).toEqual(both.queries);

        // One server is read without joins, so their limits do not matter.
        const joins = yield* p.account;
        yield* Effect.promise(() =>
          p.admin.command({
            query: `ALTER USER ${joins.name} SETTINGS join_algorithm='hash', max_bytes_in_join=1, join_overflow_mode='throw'`,
          }),
        );
        const unjoined = p.start(["--json"], joins.url);
        expect(unjoined.status, unjoined.stdout + unjoined.stderr).toBe(0);
        expect(JSON.parse(unjoined.stdout).queries).toEqual(both.queries);

        // Both periods are too much for this account, but one is not.
        const other = yield* p.account;
        const [{ rows }] = (yield* Effect.promise(async () =>
          (
            await p.admin.query({
              query: `SELECT toUInt32(count()) AS rows FROM system.query_log
                WHERE event_date >= today() - 3`,
              format: "JSONEachRow",
            })
          ).json(),
        )) as [{ rows: number }];
        yield* log("", 94, 300_000, 1, false);
        // The command reads the log twice, so both periods take 600,000 more.
        // Other tests add rows at the same time.
        yield* Effect.promise(() =>
          p.admin.command({
            query: `ALTER USER ${other.name} SETTINGS readonly=2, max_rows_to_read=${2 * rows + 300_000}`,
          }),
        );
        const limited = p.start(["--json", "--since", "2d"], other.url);
        expect(limited.status, limited.stdout + limited.stderr).toBe(0);
        const partial = JSON.parse(limited.stdout);
        expect(partial).toMatchObject({
          compared: false,
          queries: [{ runs: 50, previous: null }],
        });
        expect(partial.notes.join("\n")).toContain(
          "more time, memory or rows than allowed",
        );

        // Two files had this name, and both have another one now.
        for (const [to, sql] of [
          ["left", "SELECT id AS left_id FROM people\n"],
          ["right", "SELECT 'a different query' AS b\n"],
        ] as const) {
          yield* p.file("queries/once.sql", sql);
          git("add", "-A");
          git("commit", "-q", "-m", "x");
          git("mv", "queries/once.sql", `queries/${to}.sql`);
          git("commit", "-q", "-m", "x");
        }
        expect(p.start(["queries/once.sql"], url).stdout).toContain(
          "No runs logged for queries/left.sql or queries/right.sql.",
        );

        // Without any query left, the deleted ones can still be named.
        yield* p.fs.remove(join(p.dir, "queries"), { recursive: true });
        const [gone] = read("queries/people.sql").queries;
        expect(gone).toMatchObject({
          files: ["queries/people.sql"],
          deleted: ["queries/people.sql"],
          runs: 100,
        });
        expect(p.start(["queries/people.sql"], url).stdout).toContain(
          "queries/people.sql (deleted)",
        );
        expect(p.start([], url).stderr).toContain("Found no SQL files");
      }),
  );

  it.effect("explains an empty result to a first-time user", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.flush;
      expect(p.start().stderr).toContain("Found no SQL files");
      yield* p.file("queries/new.sql", "SELECT 1 AS one\n");
      const { status, stdout } = p.start();
      expect(status).toBe(0);
      expect(stdout).toMatch(/None of the \d+ queries logged/);
      expect(stdout).toContain("0.8.0 or later");

      // A database that nothing has used.
      const { url } = yield* database;
      const empty = p.start([], url);
      expect(empty.status).toBe(0);
      expect(empty.stdout).toContain("The log has no queries");
      expect(empty.stdout).toContain("Read from one server, ");
    }),
  );

  it.effect.skipIf(!createUsers)(
    "reports failures without credentials or server messages",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        yield* p.file("queries/new.sql", "SELECT 1 AS one\n");
        const { url, name, password } = yield* role(p.url, []);
        const change = (edit: (url: URL) => void) => {
          const changed = new URL(url);
          edit(changed);
          return changed.href;
        };
        const wrong = "wrong-" + crypto.randomUUID();
        for (const [target, message] of [
          [
            url,
            `GRANT SELECT(${columns.join(", ")}) ON system.query_log TO <account>`,
          ],
          [
            change((u) => (u.password = wrong)),
            "refused the credentials in CLICKBOX_URL",
          ],
          [change((u) => (u.port = "1")), "Could not connect to ClickHouse"],
          [
            change((u) => u.searchParams.set("unknown_option", wrong)),
            "Cannot use CLICKBOX_URL",
          ],
          [
            change((u) => {
              u.password = wrong;
              u.searchParams.set("log_level", "ERROR");
            }),
            "refused the credentials in CLICKBOX_URL",
          ],
          [
            change((u) => {
              u.search = `?http_header_X-ClickHouse-Key=abc&${wrong}`;
            }),
            "Cannot use CLICKBOX_URL",
          ],
          [`not a url ${password}`, "Cannot use CLICKBOX_URL"],
        ] as const)
          for (const args of [[], ["--json"]]) {
            const { status, stdout, stderr } = p.start(args, target);
            const output = stdout + stderr;
            expect(status).toBe(2);
            if (args.length)
              expect(JSON.parse(stdout)).toMatchObject({
                version: 1,
                error: {
                  code: "CB3002",
                  message: expect.stringContaining(message),
                },
              });
            else expect(output).toContain(message);
            for (const hidden of [name, password, wrong])
              expect(output).not.toContain(hidden);
          }
        for (const [args, message] of [
          [["--since", "1w"], "Expected --since"],
          [["--by", "cost"], "Expected --by"],
          [["--limit", "0"], "Expected --limit"],
          [["--cluster", ""], "Expected --cluster"],
          [["one.sql", "two.sql"], "Usage: clickbox insights"],
        ] as const) {
          const result = p.start([...args], url);
          expect(result.status).toBe(2);
          expect(result.stderr).toContain(
            "error CB3001 " + message.slice(0, 5),
          );
          expect(result.stderr).toContain(message);
        }
        expect(p.start([], "").stderr).toContain("Set CLICKBOX_URL");
      }),
  );
});
