import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem } from "effect";
import { join, resolve } from "node:path";
import { capture } from "./process.ts";
const cli = resolve("packages/cli/dist/index.js");
const badUrl = "http://default:secret@127.0.0.1:1";
const run = Effect.fn(function* (cwd: string, args: string[], url = badUrl) {
  const result = yield* capture(
    process.execPath,
    [cli, "check", ...args],
    cwd,
    { CLICKBOX_URL: url },
  ).pipe(Effect.timeout("12 seconds"));
  expect(result.stdout + result.stderr).not.toMatch(
    /secret|ECONNREFUSED|Caused by:/,
  );
  return result;
});
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "clickbox-check-" });
  yield* fs.makeDirectory(join(root, "queries"));
  yield* fs.makeDirectory(join(root, "migrations"));
  const schema = join(root, "migrations/20260101000000_example");
  yield* fs.makeDirectory(schema);
  yield* fs.writeFileString(
    join(schema, "001_table.sql"),
    "CREATE TABLE events (id UInt64) ENGINE=Memory",
  );
  yield* fs.writeFileString(
    join(root, "queries/a.sql"),
    "SELECT id FROM events",
  );
  return root;
});
it.live(
  "standalone checks ignore ambient credentials, deduplicate paths and collect failures",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fixture;
      yield* fs.writeFileString(join(root, "other.sql"), "DELETE FROM events");
      const ok = yield* run(root, ["--json"]);
      expect(ok.status).toBe(0);
      expect(JSON.parse(ok.stdout)).toEqual({
        version: 1,
        mode: "offline",
        project: null,
        checked: 1,
        errors: 0,
        diagnostics: [],
      });
      yield* fs.writeFileString(
        join(root, "queries/b.sql"),
        "-- é\r\nSELECT )",
      );
      const bad = yield* run(root, [
        "--json",
        "queries",
        "other.sql",
        "queries/a.sql",
      ]);
      expect(bad.status).toBe(1);
      expect(JSON.parse(bad.stdout)).toMatchObject({
        checked: 3,
        errors: 2,
        diagnostics: [
          { file: "other.sql", code: "CB1001" },
          { file: "queries/b.sql", range: { start: { line: 2, column: 8 } } },
        ],
      });
      const text = yield* run(root, ["queries/b.sql"]);
      expect(text.stdout).toBe("");
      expect(text.stderr).toContain("queries/b.sql:2:8 error CB1001");
    }).pipe(Effect.provide(NodeServices.layer)),
);
it.live(
  "resolves inherited patterns, exclusions and custom migrations from a nested directory",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fixture;
      yield* fs.writeFileString(
        join(root, "base.json"),
        JSON.stringify({
          contentMappers: [
            { package: "clickbox-cli", options: { migrations: "schema" } },
          ],
          include: ["queries/**/*.sql"],
          exclude: ["queries/b.sql"],
          files: ["extra.sql"],
        }),
      );
      yield* fs.writeFileString(
        join(root, "tsconfig.json"),
        '{"extends":"./base.json"}',
      );
      yield* fs.writeFileString(
        join(root, "queries/b.sql"),
        "DELETE FROM events",
      );
      yield* fs.writeFileString(
        join(root, "extra.sql"),
        "SELECT id FROM events",
      );
      const dir = "schema/20260101000000_example";
      yield* fs.makeDirectory(join(root, dir), { recursive: true });
      const migration = dir + "/001_table.sql";
      yield* fs.writeFileString(
        join(root, migration),
        "CREATE TABLE events (id UInt64) ENGINE=Memory",
      );
      const ok = yield* run(join(root, "queries"), ["--offline", "--json"]);
      expect(JSON.parse(ok.stdout)).toMatchObject({ checked: 2, errors: 0 });
      yield* fs.writeFileString(join(root, migration), "DROP TABLE events");
      const bad = yield* run(root, ["--json"]);
      expect(bad.status).toBe(1);
      expect(JSON.parse(bad.stdout)).toMatchObject({
        checked: 0,
        errors: 1,
        diagnostics: [{ code: "CB2001", file: migration }],
      });
    }).pipe(Effect.provide(NodeServices.layer)),
);
it.live("returns structured operational failures", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fixture;
    for (const args of [
      ["--offline", "--live"],
      ["--bad"],
      ["missing.sql"],
      ["migrations"],
      ["--live"],
    ]) {
      const bad = yield* run(root, [...args, "--json"], "");
      expect(bad.status).toBe(2);
      expect(JSON.parse(bad.stdout)).toMatchObject({
        checked: 0,
        errors: 1,
        diagnostics: [{ code: "CB3001" }],
      });
    }
    const offline = yield* run(root, ["--live", "--json"]);
    expect(offline.status).toBe(2);
    expect(JSON.parse(offline.stdout)).toMatchObject({
      checked: 0,
      diagnostics: [{ code: "CB3002" }],
    });
    yield* fs.remove(join(root, "queries/a.sql"));
    expect((yield* run(root, [])).status).toBe(2);
  }).pipe(Effect.provide(NodeServices.layer)),
);
it.live("reports the mapper rejection suite in file order", () =>
  Effect.gen(function* () {
    const result = yield* run(process.cwd(), [
      "-p",
      "e2e/tsconfig.rejections.json",
      "--json",
    ]);
    expect(result.status).toBe(1);
    const { checked, errors, diagnostics } = JSON.parse(result.stdout);
    expect(checked).toBeGreaterThanOrEqual(9);
    expect(errors).toBe(checked);
    const paths = diagnostics.map((d: { file: string }) => d.file);
    expect(paths).toEqual(paths.toSorted());
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "fresh CLI runs detect schema drift and recover after fixing the affected query",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fixture;
      const check = Effect.fn(function* (status: number) {
        const result = yield* run(root, ["--json"]);
        expect(result.status, result.stdout).toBe(status);
        return JSON.parse(result.stdout);
      });
      yield* fs.writeFileString(
        join(root, "queries/count.sql"),
        "SELECT count() AS n FROM events",
      );
      expect(yield* check(0)).toMatchObject({ checked: 2, errors: 0 });
      yield* fs.writeFileString(
        join(root, "migrations/20260101000000_example/001_table.sql"),
        "CREATE TABLE events (event_id UInt64) ENGINE=Memory",
      );
      expect(yield* check(1)).toMatchObject({
        checked: 2,
        errors: 1,
        diagnostics: [
          {
            file: "queries/a.sql",
            code: "CB1003",
            message: "UNKNOWN_IDENTIFIER",
          },
        ],
      });
      yield* fs.writeFileString(
        join(root, "queries/a.sql"),
        "SELECT event_id AS id FROM events",
      );
      expect(yield* check(0)).toMatchObject({
        checked: 2,
        errors: 0,
        diagnostics: [],
      });
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("reports the parameter values that break a query", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fixture;
    const write = (name: string, sql: string) =>
      fs.writeFileString(join(root, "queries", name), sql);
    yield* write("b.sql", "SELECT id FROM events WHERE if({all:Bool}, 1, x)");
    yield* write(
      "c.sql",
      "SELECT id FROM events WHERE if({all:Bool}, 1, id = {x:String})",
    );
    yield* write("d.sql", "SELECT id FROM events WHERE {s:Enum('a')} = 'b'");
    const result = yield* run(root, ["--json"]);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      checked: 4,
      diagnostics: [
        {
          file: "queries/b.sql",
          code: "CB1003",
          message: "UNKNOWN_IDENTIFIER when all is false",
        },
        { file: "queries/d.sql", code: "CB1002" },
      ],
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "compares desired query, command, bulk and materialized view contracts offline",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fixture;
      const ddl =
        "CREATE TABLE events (id UInt32) ENGINE=Memory; CREATE TABLE sink (id UInt32) ENGINE=Memory; CREATE MATERIALIZED VIEW mv TO sink AS SELECT id FROM events;";
      yield* fs.writeFileString(
        join(root, "migrations/20260101000000_example/001_table.sql"),
        ddl,
      );
      yield* fs.makeDirectory(join(root, "schema"));
      const desired = join(root, "schema/tables.sql");
      yield* fs.writeFileString(
        desired,
        ddl.replace("events (id UInt32", "events (id UInt64"),
      );
      yield* fs.writeFileString(
        join(root, "queries/b.sql"),
        "INSERT INTO events (id) FORMAT RowBinaryWithNamesAndTypes",
      );
      yield* fs.writeFileString(
        join(root, "queries/c.sql"),
        "INSERT INTO events (id) SELECT {id:UInt32}",
      );
      const args = ["--source", "desired", "--compare", "history", "--json"];
      const result = yield* run(root, args);
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stdout).impact).toMatchObject({
        summary: { changed: 2, broken: 1, views: 1 },
        contracts: [
          {
            before: { row: [{ ts: "number" }] },
            after: { row: [{ ts: "bigint" }] },
          },
          { after: { kind: "insert", row: [{ ts: "bigint" }] } },
          { after: { mismatch: { declared: "UInt32", expected: "UInt64" } } },
        ],
        views: [{ after: { review: ["id UInt64 → UInt32 destination"] } }],
      });
      yield* fs.writeFileString(
        join(root, "queries/c.sql"),
        "INSERT INTO events (id) SELECT {id:UInt64}",
      );
      expect((yield* run(root, args)).status).toBe(0);
      expect((yield* run(root, [...args, "--fail-on-change"])).status).toBe(1);
      yield* fs.writeFileString(desired, "DROP TABLE events");
      expect((yield* run(root, args)).status).toBe(1);
      expect((yield* run(root, ["--source", "history"])).status).toBe(1);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "pins configured desired input, rejects incomplete inventories and respects external ownership",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fixture;
      const schema = join(root, "schema");
      const external = join(root, "external");
      const ddl = "CREATE TABLE events (id UInt32) ENGINE=Memory";
      const config = join(root, "tsconfig.json");
      yield* fs.writeFileString(
        config,
        JSON.stringify({
          contentMappers: [
            { package: "clickbox-cli", options: { source: "desired" } },
          ],
          include: ["queries/**/*.sql"],
        }),
      );
      const check = (...args: string[]) => run(root, ["--json", ...args]);
      expect((yield* check()).status).toBe(1);
      yield* fs.makeDirectory(schema);
      expect((yield* check()).status).toBe(1);
      yield* fs.makeDirectory(external);
      yield* fs.writeFileString(join(external, "events.sql"), ddl);
      yield* fs.writeFileString(join(schema, "events.sql"), ddl);
      expect((yield* check()).stdout).toContain(
        "Cannot write to an external table",
      );
      expect((yield* check("--source", "history")).status).toBe(1);
      yield* fs.remove(join(external, "events.sql"));
      expect((yield* check()).status).toBe(0);
      yield* fs.writeFileString(join(schema, "duplicate.sql"), ddl);
      expect((yield* check()).stdout).toContain("Duplicate definition");
      expect((yield* check("--source", "history")).status).toBe(0);
      expect((yield* check("--source", "desired", "--live")).status).toBe(2);
      expect(
        (yield* check("--source", "history", "--compare", "live")).status,
      ).toBe(2);
      expect((yield* check("--fail-on-change")).status).toBe(2);
      yield* fs.writeFileString(
        config,
        JSON.stringify({
          contentMappers: [
            { package: "clickbox-cli", options: { source: "desire" } },
          ],
        }),
      );
      expect((yield* check("queries")).stdout).toContain("options.source");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "fails on a view it cannot describe only when the change reaches it",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fixture;
      const ddl = (events: string, other: string) =>
        `CREATE TABLE events (${events}) ENGINE=MergeTree ORDER BY id; CREATE TABLE sink (n UInt64) ENGINE=MergeTree ORDER BY n; CREATE MATERIALIZED VIEW mv TO sink AS SELECT n + throwIf(n = 0) AS n FROM events; CREATE TABLE other (id ${other}) ENGINE=Memory;`;
      const columns = "id UInt64, n UInt64";
      yield* fs.writeFileString(
        join(root, "migrations/20260101000000_example/001_table.sql"),
        ddl(columns, "UInt32"),
      );
      yield* fs.makeDirectory(join(root, "schema"));
      const check = Effect.fn(function* (
        events: string,
        other: string,
        ...args: string[]
      ) {
        yield* fs.writeFileString(
          join(root, "schema/tables.sql"),
          ddl(events, other),
        );
        return yield* run(root, [
          "--source",
          "desired",
          "--compare",
          "history",
          ...args,
        ]);
      });
      for (const other of ["UInt32", "UInt64"]) {
        const untouched = yield* check(columns, other, "--json");
        expect(untouched.status, untouched.stdout).toBe(0);
        expect(JSON.parse(untouched.stdout)).toMatchObject({
          errors: 0,
          diagnostics: [],
          impact: { limitations: [] },
        });
      }
      const message =
        "Cannot describe view mv. Review its destination columns manually.";
      const reached = yield* check(
        columns + ", extra String",
        "UInt32",
        "--json",
      );
      expect(reached.status).toBe(2);
      expect(JSON.parse(reached.stdout)).toMatchObject({
        errors: 1,
        diagnostics: [{ code: "CB3002", message, severity: "error" }],
        impact: { limitations: [message], views: [{ name: "mv" }] },
      });
      const text = yield* check(columns + ", extra String", "UInt32");
      expect(text.status).toBe(2);
      expect(text.stderr.split(message)).toHaveLength(2);
      expect(text.stderr).toContain("1 error, 1 file checked (offline)");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("compares the states of a view that the change reaches", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fixture;
    const ddl = (level: string) =>
      `CREATE TABLE events (id UInt64, size UInt32) ENGINE=MergeTree ORDER BY id; CREATE TABLE sink (id UInt64, n SimpleAggregateFunction(sum, UInt64), q AggregateFunction(quantile(0.9), UInt32)) ENGINE=AggregatingMergeTree ORDER BY id; CREATE MATERIALIZED VIEW mv TO sink AS SELECT id, count() AS n, quantileState(${level})(size) AS q FROM events GROUP BY id;`;
    yield* fs.writeFileString(
      join(root, "migrations/20260101000000_example/001_table.sql"),
      ddl("0.9"),
    );
    yield* fs.makeDirectory(join(root, "schema"));
    yield* fs.writeFileString(join(root, "schema/tables.sql"), ddl("0.5"));
    const result = yield* run(root, [
      "--source",
      "desired",
      "--compare",
      "history",
      "--json",
    ]);
    expect(result.status, result.stdout).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      diagnostics: [],
      impact: {
        limitations: [],
        views: [
          {
            name: "mv",
            before: { review: [] },
            after: {
              review: [
                "q AggregateFunction(quantile(0.5), UInt32) → AggregateFunction(quantile(0.9), UInt32) destination",
              ],
            },
          },
        ],
      },
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("reads views that replace their table from the desired schema", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fixture;
    const tables = (id: string) =>
      `CREATE TABLE events (id ${id}) ENGINE=MergeTree ORDER BY id; CREATE TABLE sink (id UInt32) ENGINE=MergeTree ORDER BY id; CREATE TABLE next (id UInt32) ENGINE=MergeTree ORDER BY id;`;
    // The first view waits for the second.
    const views = (source: string) =>
      `CREATE MATERIALIZED VIEW a REFRESH EVERY 1 DAY DEPENDS ON b TO next EMPTY AS SELECT id FROM sink; CREATE MATERIALIZED VIEW b REFRESH EVERY 1 DAY TO sink EMPTY AS SELECT id FROM ${source};`;
    yield* fs.writeFileString(
      join(root, "migrations/20260101000000_example/001_table.sql"),
      tables("UInt32") + views("events"),
    );
    yield* fs.makeDirectory(join(root, "schema"));
    const check = Effect.fn(function* (id: string, source: string) {
      yield* fs.writeFileString(
        join(root, "schema/all.sql"),
        views(source) + tables(id),
      );
      const result = yield* run(root, [
        "--source",
        "desired",
        "--compare",
        "history",
        "--json",
      ]);
      return { status: result.status, ...JSON.parse(result.stdout) };
    });
    expect(yield* check("UInt32", "events")).toMatchObject({
      status: 0,
      diagnostics: [],
    });
    expect(yield* check("UInt64", "events")).toMatchObject({
      status: 0,
      diagnostics: [],
      impact: {
        limitations: [],
        views: [
          { name: "a", after: { source: "sink", destination: "next" } },
          {
            name: "b",
            after: {
              source: "events",
              destination: "sink",
              review: ["id UInt64 → UInt32 destination"],
            },
          },
        ],
      },
    });
    expect((yield* check("UInt32", "gone")).diagnostics).toMatchObject([
      {
        code: "CB2001",
        message: expect.stringContaining("Missing view dependency gone"),
      },
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("explains a rejected live URL without repeating it", () =>
  Effect.gen(function* () {
    const root = yield* fixture;
    const live = (url: string) => run(root, ["--live", "--json"], url);
    const rejected = yield* live(badUrl + "/db?request_timout=secret");
    expect(rejected.status).toBe(2);
    expect(JSON.parse(rejected.stdout).diagnostics).toMatchObject([
      {
        code: "CB3002",
        message:
          "Cannot use CLICKBOX_URL. Unknown CLICKBOX_URL parameters: request_timout.",
      },
    ]);
    expect(JSON.parse((yield* live(badUrl)).stdout).diagnostics).toMatchObject([
      { code: "CB3002", message: "Could not connect to ClickHouse" },
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "refuses a saved schema when the migrations directory is named schema",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fixture;
      yield* fs.rename(join(root, "migrations"), join(root, "schema"));
      yield* fs.writeFileString(
        join(root, "tsconfig.json"),
        JSON.stringify({
          contentMappers: [
            { package: "clickbox-cli", options: { migrations: "schema" } },
          ],
          include: ["queries/**/*.sql"],
        }),
      );
      expect((yield* run(root, ["--json"])).status).toBe(0);
      const desired = yield* run(root, ["--source", "desired", "--json"]);
      expect(desired.status).toBe(1);
      expect(desired.stdout).toContain(
        "The migrations directory cannot be named schema",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "labels local replication adaptations without exposing Keeper arguments",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fixture;
      yield* fs.makeDirectory(join(root, "schema"));
      yield* fs.writeFileString(
        join(root, "schema/events.sql"),
        "CREATE TABLE events (id UInt64) ENGINE=ReplicatedMergeTree('/private-path','{replica}') ORDER BY id",
      );
      const result = yield* run(root, [
        "--source",
        "desired",
        "--compare",
        "history",
        "--json",
      ]);
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout).impact.columnsOnly).toEqual(["events"]);
      expect(result.stdout).not.toContain("private-path");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("lists filters that miss the sorting key only when asked", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fixture;
    yield* fs.writeFileString(
      join(root, "migrations/20260101000000_example/001_table.sql"),
      "CREATE TABLE events (id UInt64, name String) ENGINE=MergeTree ORDER BY (id, name)",
    );
    const write = (name: string, sql: string) =>
      fs.writeFileString(join(root, "queries", name), sql);
    yield* write("a.sql", "SELECT id FROM events WHERE id = {id:UInt64}");
    yield* write(
      "b.sql",
      "SELECT 'é',\r\n id FROM events WHERE lower(name) = 'x'",
    );
    yield* write(
      "c.sql",
      "-- clickbox-ignore sorting-key: small\nSELECT id FROM events WHERE lower(name) = 'x'",
    );

    const plain = yield* run(root, ["--json"]);
    expect(JSON.parse(plain.stdout)).toEqual({
      version: 1,
      mode: "offline",
      project: null,
      checked: 3,
      errors: 0,
      diagnostics: [],
    });

    const message =
      "This filter doesn't use the sorting key of events (id, name).";
    const text = yield* run(root, ["--performance"]);
    expect(text).toMatchObject({ status: 0, stderr: "" });
    expect(text.stdout.trim()).toBe(
      "queries/b.sql:2:29 note sorting-key " +
        message +
        "\n0 errors, 1 note, 3 files checked (offline)",
    );

    // A broken query fails the check as before, and others keep their notes.
    yield* write("d.sql", "SELECT missing FROM events WHERE name = 'x'");
    const json = yield* run(root, ["--performance", "--json"]);
    expect(json.status).toBe(1);
    expect(JSON.parse(json.stdout)).toEqual({
      version: 1,
      mode: "offline",
      project: null,
      checked: 4,
      errors: 1,
      diagnostics: [
        {
          code: "CB1003",
          message: expect.any(String),
          severity: "error",
          file: "queries/d.sql",
        },
      ],
      notes: [
        {
          code: "sorting-key",
          message,
          file: "queries/b.sql",
          table: "events",
          range: {
            start: { line: 2, column: 29 },
            end: { line: 2, column: 33 },
          },
        },
      ],
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("judges filters against the schema being checked", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fixture;
    const table = (key: string) =>
      "CREATE TABLE events (id UInt64, name String) ENGINE=MergeTree ORDER BY " +
      key;
    yield* fs.writeFileString(
      join(root, "migrations/20260101000000_example/001_table.sql"),
      table("name"),
    );
    yield* fs.makeDirectory(join(root, "schema"));
    yield* fs.writeFileString(join(root, "schema/events.sql"), table("id"));
    yield* fs.writeFileString(
      join(root, "queries/a.sql"),
      "SELECT id FROM events WHERE name = 'x'",
    );
    const notes = (args: string[]) =>
      run(root, ["--performance", "--json", ...args]).pipe(
        Effect.map(({ stdout }) => JSON.parse(stdout).notes),
      );
    expect(yield* notes([])).toEqual([]);
    expect(
      yield* notes(["--source", "desired", "--compare", "history"]),
    ).toMatchObject([
      { message: "This filter doesn't use the sorting key of events (id)." },
    ]);
    // A schema that cannot be loaded says nothing about filters.
    yield* fs.writeFileString(join(root, "schema/events.sql"), "SELECT )");
    expect(yield* notes(["--source", "desired"])).toBeNull();
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("refuses to work out notes for a live schema", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fixture;
    const refused = Effect.fn(function* (args: string[], message: string) {
      const result = yield* run(root, ["--performance", "--json", ...args]);
      expect(result.status).toBe(2);
      expect(JSON.parse(result.stdout)).toMatchObject({
        diagnostics: [
          { code: "CB3001", message: expect.stringContaining(message) },
        ],
        notes: null,
      });
    });
    const message = "--performance needs a schema from local files";
    yield* refused(["--live"], message);
    yield* refused(["--source", "live"], message);
    // Other usage errors have the same shape.
    yield* refused(["--project", "missing"], "");
    yield* refused(["--unknown"], "Usage");
    // After `--` it is a path.
    const path = yield* run(root, ["--json", "--bad", "--", "--performance"]);
    expect(JSON.parse(path.stdout)).not.toHaveProperty("notes");
    yield* fs.writeFileString(
      join(root, "tsconfig.json"),
      JSON.stringify({
        contentMappers: [
          { package: "clickbox-cli", options: { source: "live" } },
        ],
        include: ["queries/**/*.sql"],
      }),
    );
    yield* refused([], message);
    const offline = yield* run(root, ["--performance", "--offline", "--json"]);
    expect(JSON.parse(offline.stdout).notes).toEqual([]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("seed files are not queries", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fixture;
    yield* fs.makeDirectory(join(root, "seed"));
    yield* fs.writeFileString(join(root, "seed/events.sql"), "SELECT )");
    const all = yield* run(root, ["--json", "."]);
    expect(JSON.parse(all.stdout)).toMatchObject({ checked: 1, errors: 0 });
    const named = yield* run(root, ["seed/events.sql"]);
    expect(named.status).toBe(2);
    expect(named.stderr).toContain("Expected an application SQL file");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("warns about files that are not UTF-8, and passes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fixture;
    const bad = {
      "db/migrations/20260101000000_example/001_table.sql":
        "CREATE TABLE events (id UInt64, c String DEFAULT '\xff') ENGINE=Memory",
      "db/schema/deep/events.sql":
        "CREATE TABLE events (id UInt64, c String DEFAULT '\xff') ENGINE=Memory",
      "db/external/other.sql":
        "-- \xff\nCREATE TABLE other (id UInt64) ENGINE=Memory",
      "db/backfills/job/backfill.sql": "SELECT 1 -- \xff",
      "db/seed/events.sql": "SELECT 1, '\xff'",
      "benchmarks/slow.sql": "SELECT id FROM events -- \xff",
      "queries/a.sql": "SELECT id FROM events\nWHERE c = '\xff'",
    };
    // Clickbox does not read this.
    const hidden = "db/migrations/20260101000000_example/._001_table.sql";
    for (const [file, text] of Object.entries({ ...bad, [hidden]: "\xff" })) {
      yield* fs.makeDirectory(join(root, file, ".."), { recursive: true });
      yield* fs.writeFile(join(root, file), Buffer.from(text, "latin1"));
    }
    yield* fs.writeFileString(
      join(root, "clickbox.config.ts"),
      'export default { migrations: "db/migrations" };',
    );
    const json = yield* run(root, ["--json"]);
    expect(json.status, json.stdout).toBe(0);
    const { warnings } = JSON.parse(json.stdout);
    expect(warnings.map((w: { file: string }) => w.file).sort()).toEqual(
      Object.keys(bad).sort(),
    );
    expect(warnings).toContainEqual({
      file: "queries/a.sql",
      line: 2,
      column: 12,
      message:
        "The byte 0xFF is not UTF-8. Clickbox reads it as \uFFFD, and ClickHouse would store that.",
    });
    const text = yield* run(root, []);
    expect(text.status).toBe(0);
    expect(text.stdout).toContain("queries/a.sql:2:12 warning The byte 0xFF");
    expect(text.stdout.match(/If the file has not run yet/g)).toHaveLength(1);
    // An error keeps its exit code, and the warnings are still there.
    yield* fs.remove(join(root, "queries"), { recursive: true });
    const none = yield* run(root, ["--json"]);
    expect(none.status).toBe(2);
    expect(JSON.parse(none.stdout).warnings).toHaveLength(6);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
