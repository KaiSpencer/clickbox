import { checkServer } from "./server-version.ts";
import { Caller } from "./command.ts";
import { config } from "./config.ts";
import { serverException } from "@clickbox/migrations/attempt";
import { JournalName } from "@clickbox/migrations/journal";
import { parseArgs } from "node:util";
import {
  AnalysisEngine,
  connectionHint,
  Database,
  DatabaseError,
  refusedSetting,
} from "@clickbox/core";
import { readable, unmarked } from "@clickbox/core/exact";
import { platform, question } from "@clickbox/core/platform";
import {
  correction,
  Migrator,
  DivergentHistory,
  UnresolvedAttempt,
  ExecutionUncertain,
} from "@clickbox/migrations";
import { reconcile, rebase } from "@clickbox/migrations/reconcile";
import { checkResolved, runRebuild } from "@clickbox/migrations/rebuild";
import { createRebuild } from "@clickbox/migrations/rebuild-create";
import { afterRebuild, jobLabel, rebuildsIn } from "@clickbox/migrations/model";
import { runJob, scaffoldJob } from "@clickbox/migrations/backfill";
import { checkDesired, generate } from "@clickbox/migrations/generate";
import { hiddenWarnings } from "@clickbox/migrations/hidden";
import { compareLive, resolveAttempt } from "@clickbox/migrations/deploy";
import { driftNote } from "@clickbox/migrations/view-security";
import { adviseCluster } from "@clickbox/migrations/cluster";
import { adviseReplicas } from "@clickbox/migrations/replicas";
import { adopt, pullExternal } from "@clickbox/migrations/adopt";
import {
  adaptLocal,
  checkOwnership,
  localAnalysis,
  earlyLookups,
} from "@clickbox/migrations/local";
import {
  initialize,
  externalSteps,
  createMigration,
  load,
  projectId,
  InvalidMigration,
} from "@clickbox/migrations/source";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { resolve } from "node:path";
import { MissingEntry, project } from "./discovery.ts";

const usage = `Usage: clickbox migrate <command> [directory] [--json]

  rebase <name>   Preview reordering an unpublished migration against a trusted target
  generate <name> Compare schema/ with replayed migrations [--preview] [--rename table.old=new]
  revert <name>   Generate a forward correction for a migration directory
  resolve <id>    Verify or clear an uncertain attempt against the live target [--repaired]
  adopt           Export a baseline from CLICKBOX_URL [--table name ...]
  adopt --apply [directory]   Verify and record the baseline without running its DDL
  init            Create a project ID in the migrations directory
  create <name>   Scaffold a timestamped migration.sql
  check           Replay SQL in disposable chDB without credentials
  status          List applied and pending statements
  plan            Preview pending SQL and historical data warnings
  apply           Apply pending statements in order [--confirm <plan-token>]

Generation options: --rename-table old=new, --drop-table name, --drop-view name, --drop-dictionary name, --allow-rewrite, --no-rename, --allow-destructive, --preserve-history
Schema writes: preview first, then --confirm <token> [--allow-destructive]

clickbox schema diff | push | accept | restore
clickbox schema pull --external --table <name>
clickbox backfill create <job> --view <name> --from START --to END [--range-column COLUMN] [--strategy range|partition] [--batch-size N] [--unit hour|day|month] [--concurrency N]
clickbox backfill plan | status | run | pause | resume | resolve | reverify <job> [--ingestion-paused] [--batches N] [--concurrency N] [--batch INDEX]
clickbox rebuild create <table> [--preview]
clickbox rebuild run | resume <table> --ingestion-paused [--batches N] [--confirm TOKEN]
clickbox rebuild status | pause <table>
clickbox rebuild resolve <table> [--batch INDEX] [--confirm TOKEN]
clickbox rebuild restart <table> [--confirm TOKEN]

Live commands require CLICKBOX_URL. Only run one writer per target.`;

const warningLine = ({ path, reason }: { path: string; reason: string }) =>
  `Warning: ${path}: ${reason}`;

const live = Effect.fn("CLI.migrate")(function* (
  action: string,
  root: string,
  confirm?: string,
) {
  const runner = yield* Migrator;
  if (action === "apply") {
    const paths = yield* runner.apply(root, confirm);
    const steps = yield* load(root);
    // Later statements of this run can have moved or dropped a table again.
    const swapped = rebuildsIn(steps)
      .filter((r) => paths.includes(r.rename.path))
      .map((r) => ({
        r,
        now: afterRebuild(
          r,
          steps
            .slice(steps.indexOf(r.rename) + 1)
            .filter((s) => paths.includes(s.path)),
        ),
      }));
    return {
      data: { applied: paths },
      text: [
        paths.length ? "Applied\n" + paths.join("\n") : "Up to date",
        ...swapped.map(({ r, now }) =>
          [
            now.table === r.table
              ? `${r.table} has its new layout. Writes to it are safe again.`
              : `Rebuild ${r.migration} is done.`,
            now.old ? `The rebuild kept the old rows in ${now.old}.` : "",
          ]
            .filter(Boolean)
            .join(" "),
        ),
      ].join("\n"),
    };
  }
  const report = yield* runner.report(root, action === "plan");
  const summary = report.applied + " applied · " + report.pending + " pending";
  if (action === "status") {
    const statements = report.statements.map(
      ({ path, state, rejected, repaired }) => ({
        rejected,
        ...(repaired ? { repaired } : {}),
        path,
        state,
      }),
    );
    return {
      data: { ...report, statements },
      text: [
        summary,
        ...(report.blocked
          ? [
              "accepted" in report
                ? "Not finished: attempt " +
                  report.attempt +
                  ". ClickHouse accepted this INSERT, but Clickbox has not recorded that every replica has the rows. Do not insert them again. Run migrate apply or migrate resolve to look again."
                : "Unknown outcome for attempt " +
                  report.attempt +
                  ". Inspect the target before retrying.",
            ]
          : []),
        ...statements.map(
          (s) =>
            s.state +
            "  " +
            s.path +
            (s.rejected ? " (previously rejected)" : "") +
            (s.repaired
              ? " (recorded with --repaired: a person confirmed it, and Clickbox did not prove it)"
              : ""),
        ),
      ].join("\n"),
    };
  }
  const statements = report.statements.filter((s) => s.state === "pending");
  const lines = statements.map((s) => {
    const note = s.backfill;
    return (
      s.path +
      "\n" +
      s.sql.trim() +
      (s.warning ? "\n! " + s.warning : "") +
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
  if (report.blocker)
    lines.push(
      ("rebuild" in report.blocker
        ? "Waiting for the copy of " + report.blocker.rebuild
        : "Waiting for backfill " + report.blocker.job) +
        " at " +
        report.blocker.path +
        (report.blocker.reason ? "\n" + report.blocker.reason : ""),
    );
  for (const job of report.jobsWithoutFiles ?? [])
    lines.push(
      `! ${jobLabel(job)} has started and is not verified, or its history shows inserts that overlap or have no outcome, and its files are not in this checkout. The swap can put a table in place that holds only a part of its rows, or rows twice, also through a view. Check both tables and that it is not running anywhere. The approval covers this.`,
    );
  if (report.confirmation)
    lines.push(
      "Sensitive changes. After review, pass --confirm " + report.confirmation,
    );
  else if (report.token)
    lines.push("To apply only this plan, pass --confirm " + report.token);
  return {
    data: { ...report, statements },
    text: [
      lines.length ? [summary, ...lines].join("\n\n") : "Up to date",
      ...(report.warnings ?? []).map(warningLine),
    ].join("\n"),
  };
});

const chooseRename = (column: string, candidates: string[]) =>
  question(
    "Rename " +
      column +
      " to which column? [" +
      candidates.join(", ") +
      "] Enter to cancel: ",
  ).pipe(Effect.map((answer) => answer.trim() || undefined));

const execute = Effect.fn("CLI.execute")(function* (
  args: string[],
  directory?: string,
) {
  const { values, positionals } = yield* Effect.try({
    try: () =>
      parseArgs({
        args,
        allowPositionals: true,
        options: {
          view: { type: "string" },
          from: { type: "string" },
          to: { type: "string" },
          "batch-size": { type: "string" },
          "range-column": { type: "string" },
          "ingestion-paused": { type: "boolean" },
          batch: { type: "string" },
          strategy: { type: "string" },
          unit: { type: "string" },
          concurrency: { type: "string" },
          batches: { type: "string" },
          preview: { type: "boolean" },
          "rename-table": { type: "string", multiple: true },
          "drop-table": { type: "string", multiple: true },
          "drop-view": { type: "string", multiple: true },
          "drop-dictionary": { type: "string", multiple: true },
          "allow-rewrite": { type: "boolean" },
          "no-rename": { type: "boolean" },
          rename: { type: "string", multiple: true },
          "allow-destructive": { type: "boolean" },
          "preserve-history": { type: "boolean" },
          confirm: { type: "string" },
          repaired: { type: "boolean" },
          external: { type: "boolean" },
          apply: { type: "boolean" },
          table: { type: "string", multiple: true },
          json: { type: "boolean" },
          help: { type: "boolean", short: "h" },
        },
      }),
    catch: (error) =>
      new Error((error instanceof Error ? error.message + "\n" : "") + usage),
  });
  const [action, ...rest] = positionals;
  if (
    values.help ||
    !action ||
    action.endsWith("--help") ||
    action === "schema-" ||
    action === "backfill-" ||
    action === "rebuild-"
  )
    return { text: usage, data: { usage } };
  const generation = [
    "rename-table",
    "drop-table",
    "drop-view",
    "drop-dictionary",
    "allow-rewrite",
    "no-rename",
    "rename",
    "allow-destructive",
    "preserve-history",
  ];
  const commands: Record<string, string[]> = {
    generate: [...generation, "preview"],
    revert: [...generation, "preview"],
    adopt: values.apply ? ["apply"] : ["table"],
    apply: ["confirm"],
    resolve: ["repaired"],
    rebase: ["confirm"],
    "schema-pull": ["confirm", "external", "table"],
    "schema-accept": [...generation, "confirm"],
    "schema-restore": [...generation, "confirm"],
    "schema-push": [...generation, "confirm"],
    "backfill-create": [
      "view",
      "from",
      "to",
      "batch-size",
      "range-column",
      "strategy",
      "unit",
      "concurrency",
    ],
    "backfill-resolve": ["batch"],
    "backfill-reverify": ["ingestion-paused"],
    "backfill-run": ["ingestion-paused", "batches", "concurrency"],
    "backfill-resume": ["ingestion-paused", "batches", "concurrency"],
    "rebuild-create": ["preview"],
    "rebuild-run": ["ingestion-paused", "batches", "confirm"],
    "rebuild-resume": ["ingestion-paused", "batches", "confirm"],
    "rebuild-resolve": ["batch", "confirm"],
    "rebuild-restart": ["confirm"],
  };
  for (const flag of Object.keys(values))
    if (
      flag !== "json" &&
      (!Object.hasOwn(commands, action) || !commands[action]?.includes(flag))
    )
      return yield* Effect.fail(
        new Error("Unexpected --" + flag + " for " + action),
      );
  const job = [
    "backfill-reverify",
    "backfill-resolve",
    "backfill-plan",
    "backfill-pause",
    "backfill-run",
    "backfill-resume",
    "backfill-status",
  ].includes(action);
  const rebuild = /^rebuild-(run|status|pause|resume|resolve|restart)$/.exec(
    action,
  )?.[1];
  const named =
    job ||
    !!rebuild ||
    [
      "backfill-create",
      "rebuild-create",
      "create",
      "generate",
      "revert",
      "resolve",
      "rebase",
    ].includes(action);
  const name = named ? rest.shift() : undefined;
  if (rest.length > 1 || (named && !name))
    return yield* Effect.fail(new Error(usage));
  const caller = yield* Caller;
  const root =
    (rest[0] !== undefined && caller.cwd !== undefined
      ? resolve(caller.cwd, rest[0])
      : rest[0]) ??
    directory ??
    (yield* Effect.try({
      try: () => project(undefined, false, caller.cwd).migrations,
      catch: (error) =>
        new Error(
          error instanceof MissingEntry
            ? `Could not resolve migrations. ${error.message} Or pass a migrations directory.`
            : "Could not resolve migrations. Pass a directory explicitly.",
        ),
    }));
  if (action === "backfill-create" && name) {
    if (!values.from?.trim() || !values.to?.trim())
      return yield* Effect.fail(new Error("Provide --from and --to bounds."));
    if (values.strategy === "partition" && values["batch-size"] !== undefined)
      return yield* Effect.fail(
        new Error("Omit --batch-size for partition batching."),
      );
    const data = yield* scaffoldJob(
      root,
      name,
      values.view ?? "",
      values.from,
      values.to,
      Number(values["batch-size"]),
      values.strategy,
      values.concurrency === undefined ? undefined : Number(values.concurrency),
      values.unit,
      values["range-column"],
    );
    return {
      data,
      text: "Created " + data.dir + "\n" + data.sql + "\n" + data.verify,
    };
  }
  if (action === "rebuild-create" && name) {
    const { check, write, ...plan } = yield* createRebuild(root, name, {
      preview: values.preview,
    });
    // An unreachable server must not stop somebody who works offline. Any answer
    // that is not a pass does: apply would stop at it later.
    const target = caller.env.CLICKBOX_URL
      ? yield* check.pipe(
          Effect.provide(Database.connection(undefined, "read")),
          Effect.catch((error) =>
            error instanceof DatabaseError && !serverException(error)
              ? Effect.succeed(
                  "Could not check the database behind CLICKBOX_URL. " +
                    diagnostic(error),
                )
              : Effect.fail(error),
          ),
        )
      : "CLICKBOX_URL is not set, so no database was checked. Clickbox checks grants, row policies, other objects and disk space when you run clickbox migrate plan.";
    const path = yield* write;
    return {
      data: { ...plan, target, path },
      text: [
        ...plan.sql,
        ...plan.notes,
        target,
        path
          ? `Created ${path}\nReview it, then run clickbox migrate plan. Writes to ${name} can continue until you start the copy.`
          : "Preview only",
      ].join("\n"),
    };
  }
  if ((action === "generate" || action === "revert") && name) {
    const data = yield* generate(
      root,
      name,
      {
        noRename: values["no-rename"],
        rename: values.rename,
        renameTable: values["rename-table"],
        dropTable: values["drop-table"],
        dropView: values["drop-view"],
        dropDictionary: values["drop-dictionary"],
        rewrite: values["allow-rewrite"],
        preview: values.preview,
        chooseRename:
          caller.prompt && !values.json && !caller.env.CI
            ? chooseRename
            : undefined,
        destructive: values["allow-destructive"],
        preserve: values["preserve-history"],
      },
      action === "revert",
    );
    return {
      data,
      text: [
        ...data.risks,
        ...data.sql,
        data.path
          ? "Created " + data.path
          : data.sql.length
            ? "Preview only"
            : "No schema changes",
      ].join("\n"),
    };
  }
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
    const history = yield* load(root);
    const checked = yield* checkDesired(root, history);
    const external = yield* externalSteps(root);
    yield* checkOwnership(external, history);
    const steps = [...external, ...history];
    const { local, adaptations } = yield* adaptLocal(steps);
    // Finds a lookup that would need the source of its dictionary.
    const warnings = [
      ...(history.some((s) => s.kind === "dictionary")
        ? yield* earlyLookups(local.slice(external.length), root)
        : []),
      ...(yield* hiddenWarnings(history)),
    ];
    if (!checked || adaptations.length)
      yield* AnalysisEngine.pipe(
        Effect.provide(
          localAnalysis(local, undefined, true, external.length > 0),
        ),
      );
    return {
      text:
        "Replayed " +
        steps.length +
        " statements in chDB" +
        adaptations.map((a) => "\n" + a).join("") +
        warnings.map((warning) => "\n" + warningLine(warning)).join(""),
      data: {
        replayed: steps.length,
        ...(adaptations.length ? { adaptations } : {}),
        ...(warnings.length ? { warnings } : {}),
      },
    };
  }
  if (
    !job &&
    !rebuild &&
    ![
      "apply",
      "plan",
      "status",
      "adopt",
      "schema-diff",
      "resolve",
      "schema-accept",
      "schema-restore",
      "schema-push",
      "schema-pull",
      "rebase",
    ].includes(action)
  )
    return yield* Effect.fail(new Error(usage));
  if (!caller.env.CLICKBOX_URL)
    return yield* Effect.fail(
      new Error(
        "Set CLICKBOX_URL for " +
          action +
          " or use clickbox migrate check offline.",
      ),
    );
  // The advisory check has its own connection, so the command does not wait for
  // it. Its warning still precedes the result, which the caller prints.
  const writes =
    action === "apply" ||
    (action === "adopt" && !!values.apply) ||
    /^backfill-(run|resume|reverify)$/.test(action) ||
    /^rebuild-(run|resume|restart)$/.test(action);
  // A command that writes makes the same check itself, and can refuse. So do those
  // whose own statements decide which check is right, also for a preview.
  const advise = Effect.gen(function* () {
    const steps = yield* load(root);
    const external = yield* externalSteps(root);
    // These also read the history of the backfills that migrations wait for.
    const jobs =
      job ||
      !!rebuild ||
      ((action === "plan" || action === "rebase") &&
        steps.some((step) => step.requires));
    if (
      yield* adviseCluster(
        { steps, external },
        job ? "backfill run" : undefined,
        jobs,
      )
    )
      return;
    const id = yield* projectId(root);
    yield* adviseReplicas({ project: !!id, jobs });
  }).pipe(
    Effect.provide(Database.connection(undefined, "read")),
    // The command itself reports a bad connection or project file.
    Effect.ignore,
  );
  const check = yield* Effect.forkScoped(
    writes || /^(adopt|schema-(accept|restore|push))$/.test(action)
      ? checkServer
      : Effect.andThen(checkServer, advise),
  );
  yield* Effect.addFinalizer((exit) =>
    Exit.hasInterrupts(exit) ? Fiber.interrupt(check) : Fiber.join(check),
  );
  if (rebuild && name) {
    const batch = (text: string | undefined) =>
      text === undefined ? undefined : /^\d+$/.test(text) ? Number(text) : NaN;
    const data = yield* runRebuild(root, name, rebuild, {
      paused: !!values["ingestion-paused"],
      confirm: values.confirm,
      batches: batch(values.batches),
      batch: batch(values.batch),
      report:
        !values.json && caller.progress
          ? (line) => console.error(line)
          : undefined,
    }).pipe(
      Effect.provide(
        Database.connection(
          undefined,
          rebuild === "restart"
            ? "apply"
            : ["run", "resume"].includes(rebuild)
              ? "write"
              : "read",
        ),
      ),
    );
    return {
      data,
      text: [
        `${data.table} · ${data.state}${data.total ? ` · ${data.completed}/${data.total} batches` : ""}`,
        data.reason,
        data.next,
      ]
        .filter(Boolean)
        .join("\n"),
    };
  }
  if (job && name) {
    const data = yield* runJob(
      root,
      name,
      action.slice(9),
      !!values["ingestion-paused"],
      values.batches === undefined ? undefined : Number(values.batches),
      {
        batch:
          values.batch === undefined
            ? undefined
            : !/^\d+$/.test(values.batch)
              ? NaN
              : Number(values.batch),
        concurrency:
          values.concurrency === undefined
            ? undefined
            : Number(values.concurrency),
        report:
          !values.json && caller.progress
            ? (line) => console.error(line)
            : undefined,
      },
    ).pipe(
      Effect.provide(
        Database.connection(
          undefined,
          ["run", "resume", "reverify"].includes(action.slice(9))
            ? "write"
            : "read",
        ),
      ),
    );
    const lines = [
      name +
        " · " +
        data.state +
        " · " +
        data.completed +
        "/" +
        data.total +
        " batches",
    ];
    if ("reason" in data && data.reason) lines[0] += " · " + data.reason;
    if ("pauseRequested" in data && data.pauseRequested)
      lines[0] += " · pause requested";
    if ("batches" in data) {
      lines[0] += " · concurrency " + data.concurrency;
      if (data.elapsedMs !== undefined)
        lines[0] += " · " + Math.ceil(data.elapsedMs / 1000) + "s elapsed";
      if (data.workMs)
        lines[0] += " · " + Math.ceil(data.workMs / 1000) + "s worker time";
      if (data.etaMs)
        lines[0] += " · ETA ~" + Math.ceil(data.etaMs / 1000) + "s";
      if (action === "backfill-plan") {
        const key =
          data.partition && data.partition !== "Date"
            ? data.partition + "(" + data.column + ")"
            : data.column;
        lines.push(
          data.source +
            " → " +
            data.destination +
            " · " +
            data.strategy +
            " by " +
            key +
            " · verify each batch and full range",
        );
        lines.push(
          "Keep ingestion paused through verification. Use one coordinator and an isolated destination.",
        );
      }
      if (data.estimates !== undefined)
        lines.push(
          data.estimates
            ? "Estimated " +
                data.estimates.rows +
                " rows · " +
                data.estimates.bytes +
                " compressed bytes · " +
                data.estimates.coverage
            : "Estimates unavailable",
        );
      for (const b of data.batches) {
        const p = data.estimates?.batches[b.index];
        lines.push(
          b.index +
            "  [" +
            b.from +
            ", " +
            b.to +
            ")  " +
            b.phase +
            (b.attempt ? "  " + b.attempt : "") +
            (p ? "  ~" + p.rows + " rows · " + p.bytes + " B" : ""),
        );
      }
    }
    if ("comparesDefinitions" in data)
      lines.push(
        data.comparesDefinitions
          ? "This plan does not compare the view and its tables with the definitions that the job was created for. run and resume do, before they copy rows."
          : 'This job has no "checked" definitions, so run cannot tell whether the view or its tables changed after the job was created.',
      );
    if ("readsAll" in data && data.readsAll)
      lines.push(
        `run reads ${data.readsAll} of the whole table twice, before the first batch and before the final check, to make sure that ClickHouse finds every row of the range.`,
      );
    if ("sql" in data && "verify" in data)
      lines.push(String(data.sql), String(data.verify));
    return { data, text: lines.join("\n") };
  }
  if (action === "schema-pull") {
    if (!values.external)
      return yield* Effect.fail(
        new Error("Use schema pull --external --table <name>"),
      );
    const data = yield* pullExternal(
      root,
      values.table ?? [],
      values.confirm,
    ).pipe(Effect.provide(Database.connection(undefined, "read")));
    return {
      data,
      text: data.files.join("\n") || "External contracts unchanged",
    };
  }
  if (action === "rebase" && name) {
    const data = yield* rebase(root, name, values.confirm).pipe(
      Effect.provide(Database.connection(undefined, "read")),
    );
    return {
      data,
      text: [
        ...(data.jobs ?? []).map(
          (job) =>
            "After the rebase, set requires in backfills/" +
            job +
            "/backfill.json to the new directory name.",
        ),
        ...(data.unfinished === null
          ? [
              "Could not read the backfill history. Finish every backfill that has started before you apply this migration. If the migration changes a table of a backfill, it can no longer resume.",
            ]
          : []),
        ...(data.unfinished ?? []).map(
          (job) =>
            "Finish " +
            jobLabel(job).replace(/^./, (c) => c.toLowerCase()) +
            " before you apply this migration. If the migration changes a table of the backfill, it can no longer resume.",
        ),
        data.confirmation
          ? "Only if unpublished on every target, pass --confirm " +
            data.confirmation
          : "Rebased " + data.path,
      ].join("\n"),
    };
  }
  if (["schema-accept", "schema-restore", "schema-push"].includes(action)) {
    const data = yield* reconcile(
      root,
      action,
      {
        noRename: values["no-rename"],
        rename: values.rename,
        renameTable: values["rename-table"],
        dropTable: values["drop-table"],
        dropView: values["drop-view"],
        dropDictionary: values["drop-dictionary"],
        rewrite: values["allow-rewrite"],
        destructive: values["allow-destructive"],
        preserve: values["preserve-history"],
      },
      values.confirm,
    ).pipe(
      Effect.provide(
        Database.connection(
          undefined,
          // Only a confirmed push or restore runs DDL.
          values.confirm && action !== "schema-accept" ? "write" : "read",
        ),
      ),
    );
    return {
      data,
      text: [
        ...data.risks,
        ...data.sql,
        data.confirmation
          ? "Review and pass --confirm " + data.confirmation
          : "identitiesAccepted" in data && data.identitiesAccepted
            ? "Recorded table identities. Run schema diff to review remaining changes."
            : "blocked" in data && data.blocked
              ? "Nothing was sent. Solve what would stop this command, then preview again."
              : data.sql.length
                ? "path" in data && "guidance" in data
                  ? "Created " + data.path + "\n" + data.guidance
                  : "Verified"
                : "No changes",
      ].join("\n"),
    };
  }
  if (action === "schema-diff") {
    const { changes } = yield* compareLive(root).pipe(
      Effect.provide(Database.connection(undefined, "read")),
    );
    return {
      exitCode: changes.length ? 1 : 0,
      data: { changes },
      text:
        changes
          .map(
            (c) =>
              c.change +
              " " +
              c.name +
              "\n- " +
              (c.before ?? "") +
              "\n+ " +
              (c.after ?? "") +
              ("runs" in c && c.runs ? "\n" + driftNote(c.name, c.runs) : "") +
              (c.view
                ? "\nView " + c.view + " replaces this table on every refresh."
                : ""),
          )
          .join("\n") || "No managed drift",
    };
  }
  if (action === "resolve" && name) {
    const data = yield* resolveAttempt(root, name, !!values.repaired).pipe(
      Effect.tap(({ path }) => checkResolved(root, path)),
      Effect.provide(Database.connection(undefined, "read")),
    );
    return {
      data,
      text: data.stopped
        ? `ClickHouse did not finish ${data.path}, because it failed or somebody stopped it. No rows changed. Correct the cause if there is one, then run clickbox migrate apply to send it again.`
        : data.rejected
          ? "ClickHouse rejected " +
            data.path +
            " and " +
            (data.swap ? "changed" : "created") +
            " nothing. " +
            correction(data.pinned) +
            ", then run clickbox migrate apply."
          : data.repaired
            ? `Recorded ${data.path}, because you confirmed that every replica is repaired. Clickbox did not prove it.`
            : "Verified " + data.path,
    };
  }
  if (action === "adopt") {
    const data = yield* adopt(root, !!values.apply, values.table ?? []).pipe(
      Effect.provide(Database.connection(undefined, "read")),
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
        ("skipped" in data && Array.isArray(data.skipped)
          ? "\nSkipped internal tables that belong to no view here: " +
            data.skipped.join(", ") +
            ". A running refresh uses one with .tmp in its name. Others can be left over from a crash or a view that is gone, and can still hold rows. Clickbox never drops them."
          : "") +
        (data.recorded
          ? "\nNo application DDL executed."
          : "\nDatabase unchanged. " +
            "Review the SQL, then run clickbox migrate adopt --apply" +
            (rest[0] ? " " + rest[0] : "") +
            ("review" in data && data.review ? "\n" + data.review : "")),
    };
  }
  return yield* live(action, root, values.confirm).pipe(
    Effect.provide([
      Migrator.layer,
      Database.connection(undefined, action === "apply" ? "apply" : "read"),
    ]),
  );
}, Effect.scoped);

function diagnostic(error: unknown) {
  if (error instanceof InvalidMigration) return error.message;
  if (error instanceof DivergentHistory)
    return (
      error.path +
      ": History differs. Restore the original migration before applying. For an unpublished migration ordered before applied history, preview clickbox migrate rebase <directory-name>."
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
      (error instanceof ExecutionUncertain && error.accepted
        ? ": Not finished: attempt "
        : ": Unknown outcome for attempt ") +
      error.attempt +
      (reason ? " (" + reason + ")" : "") +
      ". " +
      ((error instanceof ExecutionUncertain && error.reason) ||
        "Inspect the target before retrying.")
    );
  }
  if (error instanceof DatabaseError && error.operation === "connect")
    return (
      "Cannot use CLICKBOX_URL. " +
      (connectionHint(error.cause) ?? "Check its format and parameters.")
    );
  if (error instanceof DatabaseError) {
    const refused = refusedSetting(error);
    return (
      "ClickHouse request failed" +
      (error.reason ? " (" + error.reason + "). " : ". ") +
      (refused ?? "Check the target and credentials.")
    );
  }
  if (error instanceof Error && !("_tag" in error)) return error.message;
  return "Cannot read or write migrations. Check the directory, journal and permissions.";
}

// Succeeds with the exit code. The caller decides what to do with it.
export const migrate = Effect.fn("CLI.command")(function* (args: string[]) {
  const { cwd } = yield* Caller;
  const json = args.includes("--json");
  const result = yield* Effect.result(
    config(cwd ?? process.cwd(), cwd !== undefined).pipe(
      Effect.mapError(
        () =>
          new Error(
            "Cannot load clickbox.config.ts. Check migrations and journal settings.",
          ),
      ),
      Effect.flatMap((settings) =>
        execute(args, settings.migrations).pipe(
          Effect.provideService(
            JournalName,
            settings.journal ?? "clickbox.migrations",
          ),
        ),
      ),
      Effect.provide(platform),
    ),
  );
  if (result._tag === "Failure") {
    const error = diagnostic(result.failure);
    if (json)
      yield* Console.log(
        JSON.stringify({
          error,
          ...(result.failure instanceof InvalidMigration &&
          result.failure.reason.startsWith("rebuild_required:")
            ? { code: "rebuild_required", target: result.failure.path }
            : {}),
        }),
      );
    else yield* Console.error(error);
    return 1;
  }
  yield* Console.log(
    json
      ? JSON.stringify(result.success.data, readable)
      : unmarked(result.success.text),
  );
  return "exitCode" in result.success ? (result.success.exitCode ?? 0) : 0;
});
