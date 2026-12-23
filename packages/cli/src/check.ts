import { checkServer } from "./server-version.ts";
import { DatabaseError } from "@clickbox/core";
import { config as loadConfig } from "./config.ts";
import * as FileSystem from "effect/FileSystem";
import { dirname, resolve } from "node:path";
import { readBytes } from "@clickbox/core/data-file";
import { parseArgs } from "node:util";
import {
  contract,
  compare,
  inspect,
  type Contract,
} from "@clickbox/analyzer/impact";
import { isSource, type Source } from "@clickbox/analyzer/project";
import { diagnostic } from "@clickbox/analyzer/diagnostics";
import { fileNotes } from "@clickbox/analyzer/notes";
import { createProber } from "@clickbox/analyzer/prober";
import { Projects, openProject, engineFor } from "@clickbox/analyzer/project";
import { refusal, stray, strayFiles } from "@clickbox/migrations/encoding";
import { InvalidMigration, load } from "@clickbox/migrations/source";
import { platform, processResult } from "@clickbox/core/platform";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  discover,
  display,
  InputError,
  NoQueries,
  project,
} from "./discovery.ts";
import { connectionMessage, Report } from "./report.ts";

const usage =
  "Usage: clickbox check [-p, --project <directory|tsconfig>] [--offline | --live | --source desired|history|live] [--compare history|live [--fail-on-change]] [--performance] [--json] [files or directories...]";

function options(args: string[]) {
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      options: {
        project: { type: "string", short: "p" },
        source: { type: "string" },
        compare: { type: "string" },
        "fail-on-change": { type: "boolean" },
        offline: { type: "boolean" },
        live: { type: "boolean" },
        performance: { type: "boolean" },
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
  files: Map<string, string>,
  mode: "offline" | Source,
  report: Report,
  comparison?: "history" | "live",
  baseline = false,
  names?: Set<string>,
) {
  const { root, config, migrations } = target;
  const failure =
    mode === "desired"
      ? "Could not load saved schema"
      : mode !== "live"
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
    const url = connectionMessage(error);
    if (url) report.add({ code: "CB3002", message: url });
    else if (baseline)
      report.add({
        code: "CB3002",
        message:
          "Cannot load " +
          mode +
          " baseline" +
          (error instanceof InvalidMigration ? " (" + error.file + ")" : ""),
      });
    else if (error instanceof InvalidMigration)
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
  const contracts = new Map<string, Contract>();
  for (const [file, sql] of files) {
    const result = yield* contract(sql).pipe(
      Effect.provideContext(engine.success),
    );
    contracts.set(file, result);
    if (result.error && (!baseline || result.error.code === "CB3002"))
      report.add(result.error, file, sql);
    if (result.error?.code === "CB3002") return;
    if (!baseline) report.checked++;
  }
  if (!baseline && report.notes !== undefined) {
    const passed = new Map(
      [...files].filter(([file]) => !contracts.get(file)?.error),
    );
    const notes = yield* Effect.acquireUseRelease(
      Effect.sync(() => createProber()),
      (prober) => fileNotes(passed, mode, prober),
      (prober) => Effect.ignore(processResult(() => prober.close())),
    ).pipe(
      Effect.provideContext(engine.success),
      // The report says so. Advice that is missing does not fail the check.
      Effect.catchCause(() => Effect.succeed(undefined)),
    );
    if (notes) {
      report.notes = [];
      for (const [file, found] of notes)
        for (const note of found) report.note(note, file, files.get(file)!);
    }
  }
  if (!comparison) return;
  const steps = (yield* Projects).sources(root);
  const state = yield* Effect.result(
    inspect(steps, names).pipe(Effect.provideContext(engine.success)),
  );
  if (state._tag === "Failure") {
    report.add({
      code: "CB3002",
      message:
        "Cannot inspect " +
        mode +
        " metadata. Check schema visibility and supported definitions.",
    });
    return;
  }
  return { ...state.success, contracts };
});

/** The files with definitions that are not UTF-8, for a mode that reads them. */
function definitionStrays(
  { root, config, migrations }: ReturnType<typeof project>,
  mode: "offline" | Source,
) {
  if (mode === "live") return [];
  const snapshot = mode === "offline" && process.env.CLICKBOX_SCHEMA;
  if (!snapshot) return strayFiles(migrations);
  const file = resolve(config ? dirname(config) : root, snapshot);
  try {
    return [stray(file, readBytes(file))];
  } catch {
    // The analysis has reported this.
    return [];
  }
}

const run = Effect.fn("Check.run")(function* (
  target: ReturnType<typeof project>,
  paths: string[],
  mode: "offline" | Source,
  report: Report,
  base?: "history" | "live",
) {
  const fs = yield* FileSystem.FileSystem;
  const files = new Map<string, string>();
  for (const path of paths) {
    const source = yield* Effect.result(fs.readFile(path));
    const file = display(target.root, path);
    if (source._tag === "Failure")
      report.add({ code: "CB3001", message: "Cannot read SQL file" }, file);
    else {
      const refused = refusal([stray(file, source.success)]);
      if (refused)
        report.add({ code: "CB1001", message: refused.reason }, file);
      else files.set(file, new TextDecoder().decode(source.success));
    }
  }
  const candidate = yield* validate(target, files, mode, report, base);
  if (!candidate || !base) return;
  const names = new Set(candidate.tables.map((t) => t.name));
  if (base === "live" && (yield* fs.exists(target.migrations))) {
    const history = yield* Effect.result(load(target.migrations));
    if (history._tag === "Failure") {
      const error = history.failure;
      report.add({
        code: "CB3002",
        message:
          "Cannot determine managed objects for live comparison" +
          (error instanceof InvalidMigration ? " in " + error.file : ""),
      });
      return;
    }
    for (const step of history.success)
      if (/^(create|view|ordinaryView)$/.test(step.kind))
        names.add(step.target);
  }
  const before = yield* validate(
    target,
    files,
    base,
    report,
    base,
    true,
    base === "live" ? names : undefined,
  );
  if (before) report.assess(compare(base, before, candidate));
});

const analyze = <E>(
  checking: Effect.Effect<
    void,
    E,
    Effect.Services<ReturnType<typeof run>> | FileSystem.FileSystem
  >,
  report: Report,
) =>
  checking.pipe(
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

/**
 * Check this project's queries against the schema/ beside this migrations
 * directory. Nothing if it has none.
 */
export const checkSaved = Effect.fn("Check.saved")(function* (
  migrations: string,
  /** Decides which version of the definitions this reads. */
  using: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | Error, R | FileSystem.FileSystem>,
) {
  const target = yield* Effect.try({
    try: () => ({ ...project(), migrations }),
    catch: (error) => error as Error,
  });
  const settings = yield* loadConfig(target.root);
  const found = yield* Effect.try({
    try: () => {
      try {
        const directory = settings.benchmarks?.directory;
        return { target, files: discover(target, [], directory) };
      } catch (error) {
        if (error instanceof NoQueries) return undefined;
        throw error;
      }
    },
    catch: (error) => error as Error,
  });
  if (!found) return undefined;
  const report = new Report();
  yield* analyze(
    using(run(found.target, found.files, "desired", report)),
    report,
  );
  return report;
});

export const check = (args: string[]) =>
  Effect.gen(function* () {
    const report = new Report();
    // Usage errors are reported in the requested form too.
    let json = args.includes("--json");
    const end = args.indexOf("--");
    if (args.slice(0, end < 0 ? undefined : end).includes("--performance"))
      report.notes = null;
    let failure = "Cannot read project configuration";
    try {
      const { values, positionals } = options(args);
      json = !!values.json;
      report.notes = values.performance ? null : undefined;
      if (values.help) {
        console.log(usage);
        return;
      }
      if (
        [values.live, values.offline, values.source !== undefined].filter(
          Boolean,
        ).length > 1
      )
        throw new InputError(usage);
      const target = project(values.project, positionals.length > 0);
      const source =
        values.source ??
        (values.live ? "live" : values.offline ? undefined : target.source);
      if (source !== undefined && !isSource(source))
        throw new InputError(usage);
      const mode = source ?? "offline";
      const base = values.compare;
      if (
        (base !== undefined &&
          (mode !== "desired" || (base !== "history" && base !== "live"))) ||
        (values["fail-on-change"] && !base)
      )
        throw new InputError(usage);
      // Only a replayed schema can be copied to plan queries against.
      if (values.performance && mode === "live")
        throw new InputError(
          "--performance needs a schema from local files. Use --offline or --source desired.",
        );
      report.mode = mode === "live" ? "live" : "offline";
      if (
        values.source !== undefined ||
        (target.source && !values.offline && !values.live)
      )
        report.source = source;
      report.strict = !!values["fail-on-change"];
      if ((mode === "live" || base === "live") && !process.env.CLICKBOX_URL)
        throw new InputError("Live analysis requires CLICKBOX_URL");
      const settings = yield* loadConfig(target.root).pipe(
        Effect.catch(() => Effect.succeed(null)),
      );
      if (!settings) throw new InputError("Invalid clickbox.config.ts");
      if (settings.migrations) target.migrations = settings.migrations;
      const { root, config } = target;
      report.project = config ? display(root, config) : null;
      failure = "Could not discover SQL files";
      const files = discover(
        target,
        positionals,
        settings.benchmarks?.directory,
      );
      if (mode === "live" || base === "live") yield* checkServer;
      yield* analyze(run(target, files, mode, report, base), report);
      const refused = refusal(definitionStrays(target, mode));
      if (refused)
        report.add(
          { code: "CB2001", message: refused.reason },
          display(root, resolve(target.migrations, "..", refused.path)),
        );
    } catch (error) {
      report.add({
        code: "CB3001",
        message: error instanceof InputError ? error.message : failure,
      });
    }

    if (json) console.log(JSON.stringify(report));
    else if (report.status) console.error(report.text());
    else console.log(report.text());
    // Allow stdout to drain even for large JSON reports.
    process.exitCode = report.status;
  });
