import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { Effect, FileSystem } from "effect";
import { expect } from "@effect/vitest";
import { backfillTable } from "@clickbox/migrations/journal";
import { cli } from "../fixtures.ts";
import { baseUrl, connect, database } from "../server.ts";

export type Kind = "project" | "legacy";

// One administrative connection for statements a test makes as the operator.
export const admin = Effect.gen(function* () {
  const client = yield* connect(baseUrl());
  const rows = <T = Record<string, unknown>>(
    query: string,
    query_params?: Record<string, unknown>,
  ) =>
    Effect.tryPromise(async () => {
      const result = await client.query({
        query,
        query_params,
        format: "JSONEachRow",
      });
      return result.json<T>();
    });
  const command = (query: string) =>
    Effect.tryPromise(() => client.command({ query })).pipe(Effect.asVoid);
  return { client, rows, command };
});
export type Admin = Effect.Success<typeof admin>;

// A private project journal name under clickbox.*, where cb_deployer may write.
export const privateJournal = () =>
  "clickbox.j_" + crypto.randomUUID().replaceAll("-", "");

// Drops both tables of a journal on scope exit, even when the test made them.
export const dropJournalOnExit = (operator: Admin, journal: string) =>
  Effect.addFinalizer(() =>
    Effect.forEach([journal, backfillTable(journal)], (table) =>
      operator.command("DROP TABLE IF EXISTS " + table + " SYNC"),
    ).pipe(Effect.ignore),
  );

// Column names and types in table order. Empty when the table is missing.
export const columns = (operator: Admin, table: string) => {
  const [db, name] = table.split(".") as [string, string];
  return operator
    .rows<{
      name: string;
      type: string;
    }>(
      "SELECT name, type FROM system.columns WHERE database={db:String} AND table={name:String} ORDER BY position",
      { db, name },
    )
    .pipe(Effect.map((rows) => rows.map((row) => row.name + " " + row.type)));
};

export const tables = (operator: Admin, db: string) =>
  operator
    .rows<{
      name: string;
    }>(
      "SELECT name FROM system.tables WHERE database={db:String} ORDER BY name",
      { db },
    )
    .pipe(Effect.map((rows) => rows.map((row) => row.name)));

export const databaseExists = (operator: Admin, db: string) =>
  operator
    .rows<{
      n: number;
    }>(
      "SELECT toUInt32(count()) AS n FROM system.databases WHERE name={db:String}",
      { db },
    )
    .pipe(Effect.map(([row]) => row!.n === 1));

export type CliResult = { readonly code: number; readonly out: any };

// Runs the built CLI with --json from the project directory, where it reads
// clickbox.config.ts. Returns the exit code and the parsed JSON either way.
export const runCli = (
  dir: string,
  url: string,
  args: ReadonlyArray<string>,
): Effect.Effect<CliResult, Error> =>
  Effect.tryPromise({
    try: (signal) =>
      promisify(execFile)("node", [cli, ...args, "--json"], {
        cwd: dir,
        signal,
        env: { ...process.env, CLICKBOX_URL: url },
      }).then(
        ({ stdout }) => ({ code: 0, out: JSON.parse(stdout) }),
        (
          error: Error & { code?: unknown; stdout?: string; stderr?: string },
        ) => {
          if (typeof error.code !== "number" || !error.stdout) throw error;
          return { code: error.code, out: JSON.parse(error.stdout) };
        },
      ),
    catch: (error) => error as Error,
  });

export type ProjectOptions = {
  readonly kind: Kind;
  // The journal setting written to clickbox.config.ts, or a function of the
  // target database name. Projects default to a private journal and null
  // writes no setting. Legacy projects ignore it and use _clickbox_migrations.
  readonly journal?: string | null | ((database: string) => string);
  // Reuse this project UUID, so two directories describe the same project.
  readonly id?: string;
  // ClickHouse settings added to the target URL as clickhouse_setting_ parameters.
  readonly settings?: Record<string, string>;
};

// A project directory with fixed migration names, so results from different
// projects compare equal, and a fresh target database.
export const journalProject = Effect.fn("Journal.project")(function* (
  options: ProjectOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const operator = yield* admin;
  const created = yield* database;
  const url = new URL(created.url);
  for (const [setting, value] of Object.entries(options.settings ?? {}))
    url.searchParams.set("clickhouse_setting_" + setting, value);
  const target = { ...created, url: url.href };
  const dir = yield* fs.makeTempDirectoryScoped({
    prefix: "clickbox-journal-",
  });
  const migrations = join(dir, "migrations");
  yield* fs.makeDirectory(migrations, { recursive: true });
  const id =
    options.kind === "project"
      ? (options.id ?? crypto.randomUUID())
      : undefined;
  if (id)
    yield* fs.writeFileString(
      join(migrations, ".clickbox.json"),
      JSON.stringify({ id }, null, 2) + "\n",
    );
  const configured =
    options.journal === undefined && options.kind === "project"
      ? privateJournal()
      : typeof options.journal === "function"
        ? options.journal(target.name)
        : (options.journal ?? undefined);
  if (configured) {
    yield* fs.writeFileString(
      join(dir, "clickbox.config.ts"),
      `export default { journal: ${JSON.stringify(configured)} };\n`,
    );
    if (configured.startsWith("clickbox.j_"))
      yield* dropJournalOnExit(operator, configured);
  }
  // The journal the CLI reads and writes for this project.
  const journal =
    options.kind === "legacy"
      ? target.name + "._clickbox_migrations"
      : (configured ?? "clickbox.migrations");
  let next = 0;
  // Migration directories get fixed, increasing timestamps.
  const migration = (name: string, sql: string) =>
    Effect.gen(function* () {
      const stamp = String(20260101000000 + next++);
      const path = join(migrations, stamp + "_" + name);
      yield* fs.makeDirectory(path);
      yield* fs.writeFileString(
        join(path, id ? "migration.sql" : "001_migration.sql"),
        sql + "\n",
      );
      return stamp + "_" + name;
    });
  const file = (path: string, contents: string) =>
    Effect.gen(function* () {
      const full = join(dir, path);
      yield* fs.makeDirectory(join(full, ".."), { recursive: true });
      yield* fs.writeFileString(full, contents);
    });
  const run = (args: ReadonlyArray<string>, url = target.url) =>
    runCli(dir, url, [...args, migrations]);
  // A command that must succeed. Returns its JSON result.
  const ok = (args: ReadonlyArray<string>, url?: string) =>
    run(args, url).pipe(
      Effect.tap(({ code, out }) =>
        Effect.sync(() =>
          expect(code, args.join(" ") + " " + JSON.stringify(out)).toBe(0),
        ),
      ),
      Effect.map(({ out }) => out),
    );
  // A command that must fail with an error matching the pattern.
  const fails = (args: ReadonlyArray<string>, pattern: RegExp, url?: string) =>
    run(args, url).pipe(
      Effect.tap(({ code, out }) =>
        Effect.sync(() => {
          expect(code, args.join(" ") + " " + JSON.stringify(out)).toBe(1);
          expect(out.error).toMatch(pattern);
        }),
      ),
      Effect.map(({ out }) => out as { error: string }),
    );
  return {
    ...target,
    kind: options.kind,
    id,
    dir,
    migrations,
    journal,
    backfills: backfillTable(journal),
    operator,
    migration,
    file,
    run,
    ok,
    fails,
  };
});
export type JournalProject = Effect.Success<ReturnType<typeof journalProject>>;

// A backfill job copying events 1 to 3 into copies, two IDs per batch.
export const copyJob = (project: JournalProject) =>
  Effect.gen(function* () {
    yield* project.file(
      "backfills/copy/backfill.json",
      JSON.stringify({
        source: "events",
        destination: "copies",
        from: 1,
        to: 4,
        batchSize: 2,
      }),
    );
    yield* project.file(
      "backfills/copy/backfill.sql",
      "INSERT INTO copies SELECT id FROM events WHERE id >= {from:UInt64} AND id < {to:UInt64}",
    );
    yield* project.file(
      "backfills/copy/verify.sql",
      "SELECT count() = 3 AS ok FROM copies WHERE id >= {from:UInt64} AND id < {to:UInt64}",
    );
  });

// The migrations behind copyJob: events with three rows and an empty copies.
export const copyMigrations = (project: JournalProject) =>
  Effect.gen(function* () {
    yield* project.migration(
      "create_events",
      "CREATE TABLE events (id UInt32) ENGINE=MergeTree ORDER BY id",
    );
    yield* project.migration("seed", "INSERT INTO events VALUES (1),(2),(3)");
    yield* project.migration(
      "create_copies",
      "CREATE TABLE copies (id UInt32) ENGINE=MergeTree ORDER BY id",
    );
  });

// Journal events for this project and target database, in append order.
export const journalEvents = (
  project: JournalProject,
  table = project.journal,
) =>
  Effect.gen(function* () {
    const present = yield* columns(project.operator, table);
    const has = (name: string) => present.some((c) => c.startsWith(name + " "));
    const scope =
      project.kind === "project"
        ? " WHERE project={id:UUID} AND database_name={db:String}"
        : "";
    return yield* project.operator.rows<{
      path: string;
      phase: string;
      attempt: string;
      duration: string | null;
      query_id?: string;
      checksum_version?: number;
    }>(
      "SELECT path, phase, attempt, " +
        (has("duration_ms") ? "toString(duration_ms)" : "NULL") +
        " AS duration" +
        (has("query_id") ? ", query_id, checksum_version" : "") +
        " FROM " +
        table +
        scope +
        (has("recorded_at")
          ? " ORDER BY recorded_at, phase = 'started' DESC"
          : "") +
        " SETTINGS select_sequential_consistency = 1",
      { id: project.id, db: project.name },
    );
  });
