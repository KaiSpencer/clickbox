import { parseArgs } from "node:util";
import { AnalysisEngine, Database, DatabaseError } from "@clickbox/core";
import { platform } from "@clickbox/core/platform";
import {
  Migrator,
  DivergentHistory,
  UnresolvedAttempt,
  ExecutionUncertain,
} from "@clickbox/migrations";
import { adopt } from "@clickbox/migrations/adopt";
import { localAnalysis } from "@clickbox/migrations/local";
import {
  initialize,
  createMigration,
  load,
  projectId,
  InvalidMigration,
} from "@clickbox/migrations/source";
import * as Effect from "effect/Effect";
import { project } from "./discovery.ts";

const usage = `Usage: clickbox migrate <command> [directory] [--json]

  adopt           Export a baseline from CLICKBOX_URL [--table name ...]
  adopt --apply   Verify and record the baseline without running its DDL
  init            Create a project ID in the migrations directory
  create <name>   Scaffold a timestamped migration.sql
  check           Replay SQL in disposable chDB without credentials
  status          List applied and pending statements
  plan            Preview pending SQL and historical data warnings
  apply           Apply pending statements in order

Live commands require CLICKBOX_URL. Only run one writer per target.`;

const live = Effect.fn("CLI.migrate")(function* (action: string, root: string) {
  const runner = yield* Migrator;
  if (action === "apply") {
    const paths = yield* runner.apply(root);
    return {
      data: { applied: paths },
      text: paths.length ? "Applied\n" + paths.join("\n") : "Up to date",
    };
  }
  const report = yield* runner.report(root, action === "plan");
  const summary = report.applied + " applied · " + report.pending + " pending";
  if (action === "status") {
    const statements = report.statements.map(({ path, state }) => ({
      path,
      state,
    }));
    return {
      data: { ...report, statements },
      text: [summary, ...statements.map((s) => s.state + "  " + s.path)].join(
        "\n",
      ),
    };
  }
  const statements = report.statements.filter((s) => s.state === "pending");
  const lines = statements.map((s) => {
    const note = s.backfill;
    return (
      s.path +
      "\n" +
      s.sql.trim() +
      (note
        ? "\n! " +
          note.source +
          " → " +
          s.target +
          " → " +
          note.destination +
          "\n  " +
          note.message
        : "")
    );
  });
  return {
    data: { ...report, statements },
    text: lines.length ? [summary, ...lines].join("\n\n") : "Up to date",
  };
});

const execute = Effect.fn("CLI.execute")(function* (args: string[]) {
  const { values, positionals } = yield* Effect.try({
    try: () =>
      parseArgs({
        args,
        allowPositionals: true,
        options: {
          apply: { type: "boolean" },
          table: { type: "string", multiple: true },
          json: { type: "boolean" },
          help: { type: "boolean", short: "h" },
        },
      }),
    catch: () => new Error(usage),
  });
  const [action, ...rest] = positionals;
  if (values.help || !action) return { text: usage, data: { usage } };
  if (
    (action !== "adopt" && (values.apply || values.table)) ||
    (values.apply && values.table)
  )
    return yield* Effect.fail(new Error(usage));
  const name = action === "create" ? rest.shift() : undefined;
  if (rest.length > 1 || (action === "create" && !name))
    return yield* Effect.fail(new Error(usage));
  const root =
    rest[0] ??
    (yield* Effect.try({
      try: () => project().migrations,
      catch: () =>
        new Error("Could not resolve migrations. Pass a directory explicitly."),
    }));
  if (action === "init") {
    const id = yield* initialize(root);
    return {
      text:
        "Project " +
        id +
        "\n" +
        root +
        "/.clickbox.json\nNext: clickbox migrate create initial",
      data: { id, root },
    };
  }
  if (action === "create" && name) {
    const path = yield* createMigration(root, name);
    return { text: "Created " + path, data: { path } };
  }
  if (action === "check") {
    yield* projectId(root);
    const steps = yield* load(root);
    yield* AnalysisEngine.pipe(Effect.provide(localAnalysis(steps)));
    return {
      text: "Replayed " + steps.length + " statements in chDB",
      data: { replayed: steps.length },
    };
  }
  if (!["apply", "plan", "status", "adopt"].includes(action))
    return yield* Effect.fail(new Error(usage));
  if (!process.env.CLICKBOX_URL)
    return yield* Effect.fail(
      new Error(
        "Set CLICKBOX_URL for " +
          action +
          " or use clickbox migrate check offline.",
      ),
    );
  if (action === "adopt") {
    const data = yield* adopt(root, !!values.apply, values.table ?? []).pipe(
      Effect.provide(Database.live),
    );
    return {
      data,
      text:
        (data.recorded
          ? "Verified and recorded "
          : "Replayed in chDB and saved ") +
        data.baseline +
        "\n" +
        data.objects.join(", ") +
        (data.recorded
          ? "\nNo application DDL executed."
          : "\nDatabase unchanged. Review the SQL, then run clickbox migrate adopt --apply" +
            (rest[0] ? " " + rest[0] : "")),
    };
  }
  return yield* live(action, root).pipe(
    Effect.provide([Migrator.layer, Database.live]),
  );
});

function diagnostic(error: unknown) {
  if (error instanceof InvalidMigration) return error.message;
  if (error instanceof DivergentHistory)
    return (
      error.path +
      ": History differs. Restore the original migration before applying."
    );
  if (
    error instanceof ExecutionUncertain ||
    error instanceof UnresolvedAttempt
  ) {
    const reason =
      error instanceof ExecutionUncertain &&
      error.cause instanceof DatabaseError
        ? error.cause.reason
        : undefined;
    return (
      error.path +
      ": Unknown outcome for attempt " +
      error.attempt +
      (reason ? " (" + reason + ")" : "") +
      ". Inspect the target before retrying."
    );
  }
  if (error instanceof DatabaseError)
    return (
      "ClickHouse request failed" +
      (error.reason ? " (" + error.reason + ")" : "") +
      ". Check the target and credentials."
    );
  if (error instanceof Error && !("_tag" in error)) return error.message;
  return "Cannot read or write migrations. Check the directory, journal and permissions.";
}
export const migrate = (args: string[]) =>
  Effect.gen(function* () {
    const json = args.includes("--json");
    const result = yield* Effect.result(
      execute(args).pipe(Effect.provide(platform)),
    );
    if (result._tag === "Failure") {
      const error = diagnostic(result.failure);
      if (json) console.log(JSON.stringify({ error }));
      else console.error(error);
      process.exitCode = 1;
    } else
      console.log(
        json ? JSON.stringify(result.success.data) : result.success.text,
      );
  });
