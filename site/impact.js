import * as Effect from "effect/Effect";
import {
  classifyMigration,
  editorTokens,
  migrationStatements,
} from "../packages/core/src/lexer.ts";
import { parseSql } from "../packages/core/src/parser.ts";
import { AnalysisEngine } from "../packages/core/src/index.ts";
import { diagnostic } from "../packages/analyzer/src/diagnostics.ts";
import {
  compare,
  contract,
  reviewViews,
} from "../packages/analyzer/src/review.ts";
import { queryModule } from "../packages/mapper/src/editor.ts";
import { adaptLocal } from "../packages/migrations/src/adapt.ts";
import {
  differences,
  readSchema,
  replayReason,
} from "../packages/migrations/src/catalog.ts";
import {
  changes,
  fault,
  InvalidMigration,
} from "../packages/migrations/src/changes.ts";
import { activeTables, classify } from "../packages/migrations/src/model.ts";
import { validateReplay } from "../packages/migrations/src/validate.ts";
import { range, Report } from "../packages/cli/src/report.ts";
import {
  analysisEngine,
  command,
  connect,
  history,
  reload,
  sandboxSql,
  storageClause,
  tables,
  version,
} from "./engine.js";
import { sandboxClass } from "./fidelity.js";

const fileLimit = 8192;
const pathPattern =
  /^(?:schema\/[\w-]+\.sql|(?:queries|commands)\/(?:[\w-]+\/)*[\w-]+\.(?:sql|ts))$/;
// The saved project: schema files, application SQL and TypeScript callers.
export const project = new Map();
export function load(files) {
  project.clear();
  for (const [path, text] of Object.entries(files)) project.set(path, text);
}
// Overlay unsaved edits. `null` removes a file.
function merge(edits = {}) {
  const files = new Map(project);
  for (const [path, text] of Object.entries(edits)) {
    if (!pathPattern.test(path))
      throw Error("Unsupported project file: " + path);
    if (text === null) files.delete(path);
    else if (typeof text !== "string" || text.length > fileLimit)
      throw Error("Keep " + path + " under 8,192 characters.");
    else files.set(path, text.replaceAll("\r\n", "\n"));
  }
  if (files.size > 64) throw Error("Keep the project under 64 files.");
  return files;
}

let candidate, verify;
const database = Effect.fn("Sandbox.database")(function* (name, session) {
  yield* command("DROP DATABASE IF EXISTS " + name);
  // A plain CREATE DATABASE aborts the single-threaded engine.
  yield* command("CREATE DATABASE " + name + " ENGINE = Memory");
  yield* command("USE " + name, session);
});

// The same admission as `definitions()`, `desiredSteps()` and local replay.
// Nothing edited reaches the engine before these checks pass.
const admit = Effect.fn("Preview.admit")(function* (files) {
  const steps = [];
  const names = [...files.keys()].filter((p) => p.startsWith("schema/"));
  if (!names.length)
    return yield* fault(
      "schema",
      "No SQL definitions. Refusing to infer deletions.",
    );
  for (const file of names.sort()) {
    const path = file.slice("schema/".length);
    const sql = files.get(file);
    const statements = yield* migrationStatements(sql).pipe(
      Effect.mapError((reason) => fault(path, String(reason))),
    );
    for (const [i, statement] of statements.entries()) {
      const id =
        statements.length === 1
          ? path
          : path + "#" + String(i + 1).padStart(8, "0");
      const classification = yield* classifyMigration(statement).pipe(
        Effect.mapError((reason) => fault(id, String(reason))),
      );
      steps.push({ path: id, sql: statement, ...classification, digest: "" });
    }
  }
  const seen = new Set();
  for (const s of steps) {
    if (s.kind !== "create" && s.kind !== "view")
      return yield* fault(
        s.path,
        "Desired schema files may contain only CREATE statements.",
      );
    if (seen.has(s.target))
      return yield* fault(s.path, "Duplicate definition for " + s.target);
    seen.add(s.target);
  }
  const desired = steps
    .sort((a, b) => Number(a.kind === "view") - Number(b.kind === "view"))
    .map((s) => ({ ...s, path: "../schema/" + s.path }));
  for (const step of desired)
    if (step.kind === "view") {
      const view = (yield* validateReplay([step])).get(step.path);
      for (const dep of [view.source, view.destination])
        if (!desired.some((s) => s.kind === "create" && s.target === dep))
          return yield* fault(step.path, "Missing view dependency " + dep);
    }
  const { local } = yield* adaptLocal(desired);
  yield* validateReplay(local);
  return { desired, local };
});

// Report an admission failure as `clickbox check` does for the saved schema.
const admissionDiagnostic = Effect.fn("Preview.admission")(
  function* (error, files) {
    if (!(error instanceof InvalidMigration))
      return { code: "CB3002", message: "Could not load saved schema" };
    const relative = error.path.replace(/^\.\.\/schema\//, "");
    const file = "schema/" + relative.replace(/#\d+$/, "");
    return {
      ...diagnostic(error),
      message:
        error.file === error.path
          ? error.reason
          : "schema/" + relative + ": " + error.reason,
      file,
      span: yield* syntaxSpan(files.get(file), relative.match(/#(\d+)$/)?.[1]),
    };
  },
);
// Locate a parser failure in the edited file, in UTF-8 bytes like the CLI.
const syntaxSpan = Effect.fn("Preview.span")(function* (sql, statement) {
  if (sql === undefined) return;
  const parts = yield* Effect.option(migrationStatements(sql));
  if (parts._tag === "None") return;
  const index = statement ? Number(statement) - 1 : 0;
  const offset = parts.value
    .slice(0, index)
    .reduce((n, part) => n + Buffer.byteLength(part), 0);
  const parsed = yield* Effect.result(parseSql(parts.value[index] ?? ""));
  if (parsed._tag === "Success" || !("start" in parsed.failure)) return;
  return {
    start: offset + parsed.failure.start,
    length: parsed.failure.length,
  };
});

// Add the byte span and line range for an inline marker in the schema file.
const located = (entry, files, span) =>
  span ? { ...entry, span, range: range(files.get(entry.file), span) } : entry;

// Storage clause of a declared CREATE TABLE: its text, engine and tree.
const storage = Effect.fn("Preview.storage")(function* (sql) {
  const ast = yield* parseSql(sql);
  return {
    engine: ast.storage.engine.name,
    text: (yield* storageClause(sql)).storage,
    tree: JSON.stringify(ast.storage),
  };
});
// Follow declared storage through CREATE, RENAME TABLE and DROP TABLE.
const declared = Effect.fn("Preview.declared")(function* (steps, base) {
  const clauses = new Map();
  for (const step of steps) {
    if (step.kind === "create") {
      const clause = yield* storage(step.sql);
      const previous = base?.get(step.target);
      clauses.set(
        step.target,
        previous?.tree === clause.tree ? previous : clause,
      );
    }
    if (step.kind === "renameTable")
      clauses.set(step.to, clauses.get(step.target));
    if (step.kind === "renameTable" || step.kind === "dropTable")
      clauses.delete(step.target);
  }
  return clauses;
});
// Columns and the column list come from the engine. The storage clause is the
// declared one, because the browser can only run Memory tables.
const snapshot = Effect.fn("Preview.snapshot")(
  function* (session, clauses, names) {
    const tables = yield* readSchema(analysisEngine(session), names);
    const result = [];
    for (const table of tables) {
      const clause = clauses.get(table.name);
      if (table.engine === "MaterializedView" || !clause) {
        result.push(table);
        continue;
      }
      result.push({
        ...table,
        engine: clause.engine,
        sql: (yield* storageClause(table.sql)).head + clause.text + ";",
      });
    }
    return result;
  },
);
const managed = (steps) => {
  const names = activeTables(steps);
  for (const s of steps) {
    if (s.kind === "view") names.add(s.target);
    if (s.kind === "dropView") names.delete(s.target);
  }
  return names;
};

const contracts = Effect.fn("Preview.contracts")(function* (files, session) {
  const result = new Map();
  const details = {};
  for (const [file, sql] of files) {
    let detail;
    const value = yield* contract(sql).pipe(
      Effect.provideService(
        AnalysisEngine,
        analysisEngine(session, (cause) => (detail = cause?.message)),
      ),
    );
    result.set(file, value);
    if (value.error && detail) details[file] = String(detail).slice(0, 500);
  }
  return { result, details };
});
const fields = (list) =>
  Object.fromEntries((list ?? []).map((f) => [f.name, f.sql]));

// Mirrors `verifiedChanges()`: plan, parse, validate, replay and compare.
const plan = Effect.fn("Preview.plan")(function* (before, after, options) {
  const renames = [];
  const result = yield* changes(before, after, {
    rename: options.rename,
    noRename: options.noRename,
    preview: true,
    // Record the candidates but decide nothing, as the non-interactive CLI.
    chooseRename: (column, candidates) =>
      Effect.sync(() => {
        renames.push({ column, candidates });
        return undefined;
      }),
  }).pipe(Effect.mapError((error) => Object.assign(error, { renames })));
  const text = result.sql.join("\n\n") + "\n";
  const steps = [];
  if (result.sql.length) {
    const statements = yield* migrationStatements(text);
    for (const [i, statement] of statements.entries()) {
      const path =
        statements.length === 1
          ? "migration.sql"
          : "migration.sql#" + String(i + 1).padStart(8, "0");
      const classification = yield* classifyMigration(statement).pipe(
        Effect.mapError((reason) => fault(path, String(reason))),
      );
      steps.push({ path, sql: statement, ...classification, digest: "" });
    }
  }
  const replay = [...history, ...steps];
  const { rewrites } = yield* validateReplay(replay);
  verify ??= yield* Effect.promise(connect);
  yield* database("verify", verify);
  for (const step of replay.filter((s) => s.kind !== "insert"))
    yield* command(yield* sandboxSql(step), verify).pipe(
      Effect.mapError((e) =>
        fault(step.path, "Schema replay failed: " + replayReason(e)),
      ),
    );
  const rebuilt = yield* snapshot(
    verify,
    yield* declared(replay, yield* declared(history)),
  );
  const mismatch = differences(after, rebuilt);
  if (mismatch.length)
    return yield* fault(
      mismatch.map((m) => m.name).join(", "),
      "Cannot reproduce the desired schema exactly. Check column order, sorting keys and unsupported changes.",
    );
  if (
    after.some(
      (t) =>
        JSON.stringify(t.columns) !==
        JSON.stringify(rebuilt.find((r) => r.name === t.name)?.columns),
    )
  )
    return yield* fault(
      "generation",
      "Replaying the candidate produced different column names, order or types.",
    );
  const planned = [];
  for (const s of steps) {
    const change = {
      ...classify(s, rewrites.has(s.path)),
      before: before.find((t) => t.name === s.target)?.sql,
      after: after.find(
        (t) => t.name === (s.kind === "renameTable" ? s.to : s.target),
      )?.sql,
    };
    const words = (yield* editorTokens(s.sql))
      .filter((t) => t.word)
      .map((t) => t.text.toUpperCase());
    planned.push({ ...change, sandbox: sandboxClass(change, words) });
  }
  return {
    value: {
      ...result,
      changes: planned,
      path: null,
      renames,
      executable:
        planned.length > 0 &&
        planned.every((c) => c.sandbox.class === "Executable"),
    },
    steps,
  };
});
// The JSON `clickbox migrate generate --preview --json` prints on refusal.
function refusal(error) {
  if (!(error instanceof InvalidMigration)) throw error;
  return {
    error: error.message,
    ...(error.reason.startsWith("rebuild_required:")
      ? { code: "rebuild_required", target: error.path }
      : {}),
    renames: error.renames ?? [],
  };
}

// Mirrors `clickbox check --source desired --compare history` and
// `clickbox migrate generate --preview`, using the sandbox as history.
const analyze = Effect.fn("Preview.analyze")(function* (files, options) {
  const report = new Report();
  report.mode = "offline";
  report.source = "desired";
  report.project = "tsconfig.json";
  const saved = [...files]
    .filter(([p]) => p.endsWith(".sql") && !p.startsWith("schema/"))
    .sort(([a], [b]) => (a < b ? -1 : 1));
  const done = (extra) => ({
    report: JSON.parse(JSON.stringify(report)),
    text: report.text(),
    ...extra,
  });
  const admitted = yield* Effect.result(admit(files));
  if (admitted._tag === "Failure") {
    const {
      span: at,
      file,
      ...entry
    } = yield* admissionDiagnostic(admitted.failure, files);
    report.add(entry, file);
    return done({
      error: entry.message,
      diagnostics: [located(report.diagnostics[0], files, at)],
    });
  }
  const { desired, local } = admitted.success;
  candidate ??= yield* Effect.promise(connect);
  yield* database("candidate", candidate);
  for (const step of local) {
    const replayed = yield* Effect.result(
      command(yield* sandboxSql(step), candidate),
    );
    if (replayed._tag === "Failure") {
      const error = new InvalidMigration({
        path: step.path,
        reason: replayReason(replayed.failure),
      });
      const {
        span: at,
        file,
        ...entry
      } = yield* admissionDiagnostic(error, files);
      report.add(entry, file);
      return done({
        error: entry.message,
        diagnostics: [located(report.diagnostics[0], files, at)],
        detail: String(replayed.failure.cause?.message ?? "").slice(0, 500),
      });
    }
  }
  const after = yield* contracts(saved, candidate);
  for (const [file, sql] of saved) {
    const value = after.result.get(file);
    if (value.error) report.add(value.error, file, sql);
    if (value.error?.code === "CB3002")
      return done({
        error: value.error.message,
        diagnostics: report.diagnostics,
      });
    report.checked++;
  }
  const baseClauses = yield* declared(history);
  const afterTables = yield* snapshot(
    candidate,
    yield* declared(desired, baseClauses),
    new Set(desired.map((s) => s.target)),
  );
  const beforeTables = yield* snapshot(
    undefined,
    baseClauses,
    managed(history),
  );
  const before = yield* contracts(saved, undefined);
  for (const [file, sql] of saved) {
    const value = before.result.get(file);
    if (value.error?.code === "CB3002") {
      report.add(value.error, file, sql);
      return done({
        error: value.error.message,
        diagnostics: report.diagnostics,
      });
    }
  }
  const adapted = (steps, local) =>
    local.filter((s, i) => s.sql !== steps[i]?.sql).map((s) => s.target);
  const state = (session, tables, steps, local, contracts) =>
    reviewViews(tables, steps).pipe(
      Effect.provideService(AnalysisEngine, analysisEngine(session)),
      Effect.map((review) => ({
        tables,
        ...review,
        adapted: adapted(steps, local),
        contracts,
      })),
    );
  const historyLocal = (yield* adaptLocal(history)).local;
  report.assess(
    compare(
      "history",
      yield* state(
        undefined,
        beforeTables,
        history,
        historyLocal,
        before.result,
      ),
      yield* state(candidate, afterTables, desired, local, after.result),
    ),
  );
  const planned = yield* Effect.result(
    plan(beforeTables, afterTables, options),
  );
  const modules = {};
  for (const [file, sql] of saved) {
    const value = after.result.get(file);
    if (value.error) continue;
    const { text } = yield* queryModule(sql, {
      kind: value.kind,
      dynamic: value.dynamic,
      params: fields(value.params),
      row: fields(value.row),
    });
    modules[file] = text;
  }
  return done({
    impact: report.impact,
    diagnostics: report.diagnostics.map((d) => ({
      ...d,
      span: after.result.get(d.file)?.error?.span,
    })),
    details: { ...before.details, ...after.details },
    plan:
      planned._tag === "Success"
        ? planned.success.value
        : refusal(planned.failure),
    steps: planned._tag === "Success" ? planned.success.steps : undefined,
    modules,
  });
});

const run = (effect) => Effect.runPromise(effect);
// `check` type-checks callers against the generated modules (typescript.js).
async function preview(files, { rename, noRename }, check) {
  const { steps, modules, ...result } = await run(
    analyze(files, { rename, noRename }),
  );
  if (modules && check) result.callers = check(files, modules);
  return { result: { ...result, engine: version }, steps };
}
export async function impact(request = {}, check) {
  return (await preview(merge(request.files), request, check)).result;
}
export async function save(request, check) {
  const next = merge(request.files);
  project.clear();
  for (const [path, text] of next) project.set(path, text);
  return impact({ rename: request.rename, noRename: request.noRename }, check);
}
let applied = 0;
// Runs only a plan whose every statement behaves here as on MergeTree, and only
// the plan just computed for the submitted files.
export async function apply(request, check) {
  const next = merge(request.files);
  const { result, steps } = await preview(next, request);
  if (result.error) throw Error(result.error);
  if (!result.plan.sql)
    throw Error("The planner refused this schema. " + result.plan.error);
  if (JSON.stringify(result.plan.sql) !== JSON.stringify(request.sql))
    throw Error("The schema changed. Review the migration again.");
  if (!result.plan.executable)
    throw Error(
      result.plan.changes.length
        ? "Preview only. " +
            result.plan.changes
              .filter((c) => c.sandbox.class !== "Executable")
              .map((c) => c.sandbox.reason)
              .join(" ")
        : "No schema changes to apply.",
    );
  const prefix = "playground_" + String(++applied).padStart(4, "0") + "/";
  for (const [i, step] of steps.entries()) {
    try {
      await run(command(await run(sandboxSql(step))));
    } catch (error) {
      // Earlier statements stay applied. Say how many, never imply a rollback.
      await reload();
      let cause = error;
      while (cause?.cause) cause = cause.cause;
      throw Error(
        "Statement " +
          (i + 1) +
          " of " +
          steps.length +
          " failed" +
          (i ? " after " + i + " ran. " : " and nothing ran. ") +
          String(cause?.message || cause),
      );
    }
    history.push({ ...step, path: prefix + step.path });
  }
  project.clear();
  for (const [path, text] of next) project.set(path, text);
  await reload();
  return { applied: result.plan.sql, tables, ...(await impact({}, check)) };
}
