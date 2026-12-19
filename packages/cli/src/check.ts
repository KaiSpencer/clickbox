import { DatabaseError } from "@clickbox/core";
import { config as loadConfig } from "./config.ts";
import * as FileSystem from "effect/FileSystem";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { analyze } from "@clickbox/analyzer";
import { diagnostic } from "@clickbox/analyzer/diagnostics";
import { Projects, openProject, engineFor } from "@clickbox/analyzer/project";
import { InvalidMigration } from "@clickbox/migrations/source";
import { platform } from "@clickbox/core/platform";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { discover, display, InputError, project } from "./discovery.ts";
import { Report } from "./report.ts";

const usage =
  "Usage: clickbox check [-p, --project <directory|tsconfig>] [--offline | --live] [--json] [files or directories...]";

function options(args: string[]) {
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      options: {
        project: { type: "string", short: "p" },
        offline: { type: "boolean" },
        live: { type: "boolean" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch {
    throw new InputError(usage);
  }
}

const validate = Effect.fn("Check.validate")(function* (
  target: ReturnType<typeof project>,
  files: string[],
  mode: "offline" | "live",
  report: Report,
) {
  const { root, config, migrations } = target;
  const failure =
    mode === "offline"
      ? "Could not load migrations from " + display(root, migrations)
      : "Could not connect to ClickHouse";
  yield* openProject(
    root,
    config ?? resolve(root, "tsconfig.json"),
    migrations,
    mode,
  );
  const engine = yield* Effect.result(engineFor(root));
  if (engine._tag === "Failure") {
    const error = engine.failure;
    if (error instanceof InvalidMigration)
      report.add(
        {
          ...diagnostic(error),
          message: error.file === error.path ? error.reason : error.message,
        },
        error.file.startsWith("CLICKBOX_")
          ? error.file
          : display(root, resolve(migrations, error.file)),
      );
    else
      report.add({
        code: "CB3002",
        message:
          error instanceof DatabaseError && error.operation === "chdb.import"
            ? (error.reason ?? failure)
            : failure,
      });
    return;
  }
  const fs = yield* FileSystem.FileSystem;
  for (const path of files) {
    const file = display(root, path);
    const source = yield* Effect.result(fs.readFileString(path));
    if (source._tag === "Failure") {
      report.add({ code: "CB3001", message: "Cannot read SQL file" }, file);
      continue;
    }
    const sql = source.success;
    const result = yield* Effect.result(
      analyze(sql).pipe(Effect.provideContext(engine.success)),
    );
    if (result._tag === "Failure") {
      const issue = diagnostic(result.failure);
      report.add(issue, file, sql);
      if (issue.code === "CB3002") break;
    }
    report.checked++;
  }
});

export const check = (args: string[]) =>
  Effect.gen(function* () {
    const report = new Report();
    let json = args.includes("--json");
    let failure = "Cannot read project configuration";
    try {
      const { values, positionals } = options(args);
      json = !!values.json;
      if (values.help) {
        console.log(usage);
        return;
      }
      if (values.live && values.offline) throw new InputError(usage);
      const mode = values.live ? "live" : "offline";
      report.mode = mode;
      if (values.live && !process.env.CLICKBOX_URL)
        throw new InputError("--live requires CLICKBOX_URL");
      const target = project(values.project, positionals.length > 0);
      const settings = yield* loadConfig(target.root).pipe(
        Effect.catch(() => Effect.succeed(null)),
      );
      if (!settings) throw new InputError("Invalid clickbox.config.ts");
      if (settings.migrations) target.migrations = settings.migrations;
      const { root, config } = target;
      report.project = config ? display(root, config) : null;
      failure = "Could not discover SQL files";
      const files = discover(target, positionals);
      yield* validate(target, files, mode, report).pipe(
        Effect.provide(Layer.merge(platform, Projects.layer)),
        Effect.catchCause(() =>
          Effect.sync(() =>
            report.add({
              code: "CB3002",
              message: "SQL analysis failed unexpectedly",
            }),
          ),
        ),
      );
    } catch (error) {
      report.add({
        code: "CB3001",
        message: error instanceof InputError ? error.message : failure,
      });
    }

    if (json) console.log(JSON.stringify(report));
    else if (report.errors) console.error(report.text());
    else console.log(report.text());
    // Allow stdout to drain even for large JSON reports.
    process.exitCode = report.status;
  });
