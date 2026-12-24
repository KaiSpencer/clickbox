import { execFile } from "node:child_process";
import { join } from "node:path";
import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { executeCommand } from "../packages/cli/src/command.ts";
import { cli, clickbox } from "./fixtures.ts";
import { emptyProject, serverTests } from "./server.ts";

// Other suites run project commands inside the test worker. This one proves
// that the built executable and the shared boundary agree on stdout, stderr
// and exit status for every command, so those suites also describe the binary.
type Result = { exitCode: number; stdout: string; stderr: string };
type Run = (argv: readonly string[]) => Effect.Effect<Result, unknown>;

const subprocess = (
  argv: readonly string[],
  url: string | undefined,
  cwd: string,
) =>
  Effect.callback<Result>((resume) => {
    execFile(
      process.execPath,
      [cli, ...argv],
      { cwd, env: { ...process.env, CLICKBOX_URL: url } },
      (error, stdout, stderr) =>
        resume(
          Effect.succeed({
            exitCode: error ? Number(error.code) : 0,
            stdout,
            stderr,
          }),
        ),
    );
  });

const project = Effect.gen(function* () {
  const target = yield* emptyProject;
  // Everything that legitimately differs between two equal projects.
  const mask = (text: string) =>
    text
      // A process sees the resolved path of a symlinked temporary directory.
      .replaceAll("/private" + target.dir, "<dir>")
      .replaceAll(target.dir, "<dir>")
      .replaceAll(target.database, "<database>")
      .replaceAll(target.journal, "<journal>")
      .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "<uuid>")
      .replace(/\b\d{14}_/g, "<time>_")
      // Digests and tokens cover the migration timestamps masked above.
      .replace(/\b(?:[0-9a-f]{20}|[0-9a-f]{64})\b/g, "<token>")
      .replace(/"(elapsedMs|workMs|etaMs)":\d+/g, '"$1":0');
  return { ...target, mask };
});
type Project = Effect.Success<typeof project>;
const masked = (target: Project, result: Result) => ({
  exitCode: result.exitCode,
  stdout: target.mask(result.stdout),
  stderr: target.mask(result.stderr),
});
const confirmation = (result: Result): string =>
  JSON.parse(result.stdout).confirmation;

// One operator session over every command that changes a project or a target.
// Returns each result in order.
const session = Effect.fn("Cli.session")(function* (target: Project, run: Run) {
  const results: { argv: readonly string[]; result: Result }[] = [];
  const step = Effect.fn("Cli.step")(function* (...argv: string[]) {
    const result = yield* run(argv);
    results.push({
      argv: argv.map(target.mask),
      result: masked(target, result),
    });
    return result;
  });
  const json = (...argv: string[]) => step(...argv, "--json");
  const confirmed = Effect.fn("Cli.confirmed")(function* (...argv: string[]) {
    const token = confirmation(yield* json(...argv));
    expect(token, argv.join(" ")).toMatch(/^[0-9a-f]{20}$/);
    return yield* json(...argv, "--confirm", token);
  });
  const { file, command } = target;
  yield* json("migrate", "init");
  yield* json("migrate", "generate", "initial", "--preview");
  yield* json("migrate", "generate", "initial");
  yield* step("migrate", "plan");
  yield* json("migrate", "apply");
  yield* json("migrate", "apply");
  yield* step("migrate", "status");
  yield* json("migrate", "check");
  yield* json("schema", "diff");
  // A destination, a view and its history.
  yield* target.addMigration(
    "counts",
    "CREATE TABLE totals (id UInt32, n UInt64) ENGINE=MergeTree ORDER BY id;\nCREATE MATERIALIZED VIEW counts TO totals AS SELECT id, count() AS n FROM events GROUP BY id",
  );
  yield* command("INSERT INTO events SELECT number FROM numbers(6)");
  yield* json("migrate", "apply");
  yield* json(
    "backfill",
    "create",
    "history",
    "--view",
    "counts",
    "--from",
    "0",
    "--to",
    "6",
    "--batch-size",
    "3",
  );
  yield* json("backfill", "plan", "history");
  yield* json("backfill", "run", "history");
  yield* json("backfill", "pause", "history");
  yield* json("backfill", "resume", "history", "--ingestion-paused");
  yield* json("backfill", "status", "history");
  yield* step("backfill", "status", "history");
  // Drift, both ways out.
  yield* command("ALTER TABLE events ADD COLUMN label String");
  yield* json("schema", "diff");
  yield* step("schema", "diff");
  yield* json("migrate", "generate", "blocked", "--preview");
  yield* json("schema", "accept", "--confirm", "0".repeat(20));
  yield* confirmed("schema", "accept");
  yield* command("ALTER TABLE events ADD COLUMN extra String");
  yield* confirmed("schema", "restore", "--allow-destructive");
  yield* file(
    "schema/events.sql",
    "CREATE TABLE events (id UInt32, label String, m UInt8) ENGINE=MergeTree ORDER BY id",
  );
  yield* file(
    "schema/counts.sql",
    "CREATE TABLE totals (id UInt32, n UInt64) ENGINE=MergeTree ORDER BY id;\nCREATE MATERIALIZED VIEW counts TO totals AS SELECT id, count() AS n FROM events GROUP BY id",
  );
  yield* confirmed("schema", "push");
  yield* json("schema", "diff");
  // A destructive change needs the token from its plan.
  yield* confirmed("schema", "restore", "--allow-destructive");
  yield* target.addMigration(
    "drop_label",
    "ALTER TABLE events DROP COLUMN label",
  );
  yield* json("migrate", "apply");
  const token = confirmation(yield* json("migrate", "plan"));
  yield* json("migrate", "apply", "--confirm", token);
  yield* json("migrate", "revert", "drop_label", "--preview");
  yield* json("migrate", "resolve", "unknown-attempt");
  yield* json("migrate", "rebase", "20200101000000_missing");
  return results;
});

// chDB binds one data directory per process, so the shared runs stay in order.
serverTests("CLI parity", (it) => {
  it.effect(
    "a session of commands reports the same results from both entry points",
    () =>
      Effect.gen(function* () {
        const binary = yield* project;
        const shared = yield* project;
        const [expected, actual] = yield* Effect.all(
          [
            session(binary, (argv) => subprocess(argv, binary.url, binary.dir)),
            session(shared, (argv) => clickbox(argv, shared.url, shared.dir)),
          ],
          { concurrency: 2 },
        );
        expect(actual).toEqual(expected);
        // The session covers success and refusal, not one repeated error.
        expect(new Set(expected.map((r) => r.result.exitCode))).toEqual(
          new Set([0, 1]),
        );
      }),
    120_000,
  );

  it.effect("adoption and external contracts agree", () =>
    Effect.gen(function* () {
      const adopt = Effect.fn("Cli.adopt")(function* (
        target: Project,
        run: Run,
      ) {
        yield* target.command(
          "CREATE TABLE events (id UInt32) ENGINE=MergeTree ORDER BY id",
        );
        yield* target.command(
          "CREATE TABLE upstream (id UInt32) ENGINE=MergeTree ORDER BY id",
        );
        const results: Result[] = [];
        const step = Effect.fn("Cli.step")(function* (...argv: string[]) {
          const result = yield* run([...argv, "--json"]);
          results.push(masked(target, result));
          return result;
        });
        // adopt writes schema/ itself.
        yield* target.fs.remove(join(target.dir, "schema"), {
          recursive: true,
        });
        yield* step("migrate", "adopt", "--table", "events");
        yield* step("migrate", "adopt", "--apply");
        const pull = ["schema", "pull", "--external", "--table", "upstream"];
        const preview = yield* step(...pull);
        yield* step(...pull, "--confirm", confirmation(preview) ?? "none");
        yield* step("schema", "diff");
        yield* target.command("ALTER TABLE upstream ADD COLUMN n UInt8");
        yield* step("schema", "diff");
        return results;
      });
      const binary = yield* project;
      const shared = yield* project;
      const [expected, actual] = yield* Effect.all(
        [
          adopt(binary, (argv) => subprocess(argv, binary.url, binary.dir)),
          adopt(shared, (argv) => clickbox(argv, shared.url, shared.dir)),
        ],
        { concurrency: 2 },
      );
      expect(actual).toEqual(expected);
      expect(expected.at(-1)?.stdout).toMatch(/External schema changed/);
    }),
  );

  it.effect("a token from one entry point authorises the other", () =>
    Effect.gen(function* () {
      const target = yield* project;
      yield* target.addMigration(
        "initial",
        "CREATE TABLE events (id UInt32, n UInt8, m UInt8) ENGINE=MergeTree ORDER BY id",
      );
      const shared: Run = (argv) => clickbox(argv, target.url, target.dir);
      const binary: Run = (argv) => subprocess(argv, target.url, target.dir);
      expect((yield* shared(["migrate", "apply", "--json"])).exitCode).toBe(0);
      for (const [column, plan, apply] of [
        ["n", shared, binary],
        ["m", binary, shared],
      ] as const) {
        yield* target.addMigration(
          "drop_" + column,
          "ALTER TABLE events DROP COLUMN " + column,
        );
        const token = confirmation(yield* plan(["migrate", "plan", "--json"]));
        const result = yield* apply([
          "migrate",
          "apply",
          "--confirm",
          token,
          "--json",
        ]);
        expect(result.exitCode, result.stdout).toBe(0);
        // The next command sees the journal the other entry point wrote.
        const status = yield* plan(["migrate", "status", "--json"]);
        expect(JSON.parse(status.stdout).pending).toBe(0);
      }
    }),
  );

  it.effect("usage, argument and connection failures agree", () =>
    Effect.gen(function* () {
      const target = yield* project;
      const cases: (readonly [
        argv: readonly string[],
        url?: string | undefined,
      ])[] = [
        [["migrate", "--help"], target.url],
        [["schema"], target.url],
        [["backfill", "--help"], target.url],
        [["migrate", "unknown"], target.url],
        [["migrate", "status", "--unknown"], target.url],
        [["migrate", "status", "--confirm", "x"], target.url],
        [["migrate", "status"]],
        [["migrate", "status", "--json"]],
        [["migrate", "plan", "missing", "--json"], target.url],
        [["migrate", "status"], "not a url"],
        [["migrate", "status"], target.url + "?unknown=1"],
        [
          ["migrate", "status", "--json"],
          "http://default:wrong@127.0.0.1:1/none",
        ],
      ];
      for (const [argv, url] of cases) {
        const [shared, binary] = yield* Effect.all(
          [clickbox(argv, url, target.dir), subprocess(argv, url, target.dir)],
          { concurrency: 2 },
        );
        expect(shared, argv.join(" ")).toEqual(binary);
      }
    }),
  );

  it.effect(
    "concurrent commands keep their own project, environment and output",
    () =>
      Effect.gen(function* () {
        const targets = yield* Effect.all([project, project, project]);
        for (const [i, target] of targets.entries()) {
          yield* target.addMigration(
            "initial",
            `CREATE TABLE t${i} (id UInt32) ENGINE=MergeTree ORDER BY id`,
          );
          if (i) yield* clickbox(["migrate", "apply"], target.url, target.dir);
        }
        const before = { ...process.env };
        const exitCode = process.exitCode;
        const cwd = process.cwd();
        const results = yield* Effect.all(
          targets.map((target, i) =>
            // Discover the migrations directory from the caller's directory.
            executeCommand({
              argv: ["migrate", "status", "--json"],
              cwd: target.dir,
              env: { CLICKBOX_URL: i === 2 ? undefined : target.url },
            }),
          ),
          { concurrency: "unbounded" },
        );
        const [pending, applied, unset] = results.map((r) => ({
          exitCode: r.exitCode,
          body: JSON.parse(r.stdout),
        }));
        expect(pending).toMatchObject({
          exitCode: 0,
          body: { applied: 0, pending: 1 },
        });
        expect(applied).toMatchObject({
          exitCode: 0,
          body: { applied: 1, pending: 0 },
        });
        expect(unset).toMatchObject({
          exitCode: 1,
          body: { error: expect.stringMatching(/Set CLICKBOX_URL/) },
        });
        expect({ ...process.env }).toEqual(before);
        expect(process.exitCode).toBe(exitCode);
        expect(process.cwd()).toBe(cwd);
      }),
  );

  it.effect("a changed config applies to the next command", () =>
    Effect.gen(function* () {
      const target = yield* project;
      const status = clickbox(
        ["migrate", "status", "--json"],
        target.url,
        target.dir,
      );
      yield* target.addMigration(
        "initial",
        "CREATE TABLE events (id UInt32) ENGINE=MergeTree ORDER BY id",
      );
      yield* clickbox(["migrate", "apply"], target.url, target.dir);
      expect(JSON.parse((yield* status).stdout).pending).toBe(0);
      // A journal that does not exist yet holds no history.
      yield* target.file(
        "clickbox.config.ts",
        `export default { journal: ${JSON.stringify(target.journal + "_other")} };\n`,
      );
      expect(JSON.parse((yield* status).stdout).pending).toBe(1);
      yield* target.file("clickbox.config.ts", "export default { nope: 1 };\n");
      expect((yield* status).stdout).toMatch(/Cannot load clickbox.config.ts/);
    }),
  );
});
