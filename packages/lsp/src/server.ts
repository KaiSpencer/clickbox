import { DatabaseError } from "@clickbox/core";
import { editorTokens, projection } from "@clickbox/core/lexer";
import {
  fixes,
  parameterCompletion,
  resultInfo,
  warnings,
  type Warning,
} from "./assistance.ts";
import { getTsconfig } from "get-tsconfig";
import { dirname, relative, resolve, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

import { platform, type Platform } from "@clickbox/core/platform";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";

import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";
import { prepareDiagnostic } from "@clickbox/analyzer";
import { catalog } from "@clickbox/analyzer/catalog";
import {
  Projects,
  closeProject,
  engineFor,
  MapperOptions,
  migrationDirectory,
  openProject,
} from "@clickbox/analyzer/project";
import { parseSql, SqlSyntaxError } from "@clickbox/core/parser";
import {
  createConnection,
  TextDocuments,
  TextDocumentSyncKind,
  DiagnosticSeverity,
  type Diagnostic,
  type TextDocumentPositionParams,
} from "vscode-languageserver/node.js";
import { TextDocument } from "vscode-languageserver-textdocument";
import { byteRange } from "./syntax.ts";
import { indexSchema, type Snapshot, format, inspect } from "./sql.ts";

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && !/^\.\.(?:[\\/]|$)/.test(rel);
}
const isMapper = Schema.is(
  Schema.Struct({
    package: Schema.Literal("@clickbox/mapper"),
    options: Schema.optional(MapperOptions),
  }),
);
function projectFor(root: string, uri: string) {
  if (!uri.startsWith("file:")) return;
  const path = fileURLToPath(uri);
  if (!inside(root, path)) return;
  const nearest = getTsconfig(dirname(path));
  if (!nearest || !inside(root, nearest.path)) return;
  const entries: unknown =
    "contentMappers" in nearest.config
      ? nearest.config.contentMappers
      : undefined;
  if (!Array.isArray(entries)) return;
  const entry = entries.find(isMapper);
  if (!entry) return;
  const directory = migrationDirectory(nearest.path, entry.options);
  return {
    config: nearest.path,
    directory,
    migration: inside(directory, path),
  };
}

function diagnostic(doc: TextDocument, error: unknown): Diagnostic {
  const syntax = error instanceof SqlSyntaxError;
  const cause =
    error && typeof error === "object" && "cause" in error
      ? error.cause
      : error;
  return {
    severity: DiagnosticSeverity.Error,
    source: "clickbox",
    message: syntax
      ? error.message
      : error instanceof DatabaseError
        ? (error.reason ?? "Database unavailable")
        : String(cause),
    range: syntax
      ? byteRange(doc, error.start, error.start + error.length)
      : { start: doc.positionAt(0), end: doc.positionAt(doc.getText().length) },
  };
}

export function start() {
  const connection = createConnection(process.stdin, process.stdout);
  const documents = new TextDocuments(TextDocument);
  const runtime = ManagedRuntime.make(Layer.merge(platform, Projects.layer));

  const timers = new Map<string, NodeJS.Timeout>();
  const opened = new Map<string, string>();
  const owners = new Map<string, ReturnType<typeof projectFor>>();
  function owner(uri: string) {
    if (!owners.has(uri)) owners.set(uri, projectFor(root, uri));
    return owners.get(uri);
  }
  let root = process.cwd();
  let generation = 0;
  // Only engine operations need exclusivity. Once built, immutable snapshots
  // can answer requests while a different project is being described.
  const database = Semaphore.makeUnsafe(1);
  const snapshots = new Map<string, Snapshot>();
  const pending = new Set<Promise<unknown>>();
  function run<A, E>(
    task: Effect.Effect<A, E, Platform | Projects>,
    fallback: A,
  ) {
    const result = runtime.runPromise(task).catch((error) => {
      connection.console.error(String(error));
      return fallback;
    });
    pending.add(result);
    void result.then(() => pending.delete(result));
    return result;
  }
  const engine = Effect.fn("LSP.engine")(function* (
    config: string,
    directory: string,
  ) {
    if (!opened.has(config)) {
      yield* openProject(config, config, directory);
      opened.set(config, directory);
    }
    return yield* engineFor(config);
  });

  type Report = { info?: ReturnType<typeof resultInfo>; issues: Warning[] };
  const reports = new Map<string, PromiseWithResolvers<Report | undefined>>();
  function clear(uri: string) {
    reports.get(uri)?.resolve(undefined);
    reports.delete(uri);
    clearTimeout(timers.get(uri));
    timers.delete(uri);
  }
  let hints = true;
  connection.onInitialize((params) => {
    const options: unknown = params.initializationOptions;
    hints = !(
      options &&
      typeof options === "object" &&
      "inlayHints" in options &&
      options.inlayHints === false
    );

    if (params.rootUri?.startsWith("file:"))
      root = resolve(fileURLToPath(params.rootUri));
    return {
      capabilities: {
        textDocumentSync: {
          openClose: true,
          change: TextDocumentSyncKind.Incremental,
          save: true,
        },
        completionProvider: { triggerCharacters: [".", "{"] },
        hoverProvider: true,
        inlayHintProvider: hints,
        codeActionProvider: {
          codeActionKinds: ["quickfix", "refactor.rewrite"],
        },
        definitionProvider: true,
        documentFormattingProvider: true,
      },
    };
  });
  function schedule(document: TextDocument) {
    const { uri, version } = document,
      epoch = generation;
    clear(uri);
    const pendingReport = Promise.withResolvers<Report | undefined>();
    reports.set(uri, pendingReport);
    const report: Report = { issues: [] };
    const current = () =>
      reports.get(uri) === pendingReport &&
      document.version === version &&
      epoch === generation;
    timers.set(
      uri,
      setTimeout(() => {
        timers.delete(uri);
        if (!current()) return;
        const task = Effect.gen(function* () {
          if (!current()) return;
          const project = owner(uri);
          if (!project) return;
          const sql = document.getText();
          if (!sql.trim()) return;
          if (project.migration) {
            yield* parseSql(sql);
            return;
          }
          const check = yield* prepareDiagnostic(sql);
          if (!check || !current()) return;
          const tokens = yield* editorTokens(sql);
          if (tokens.some((t) => t.text === "{")) {
            // An inaccessible catalog should not disable result inference.
            const snapshot = yield* snapshotFor(uri).pipe(
              Effect.orElseSucceed(() => undefined),
            );
            if (snapshot && current())
              report.issues = yield* warnings(document, tokens, snapshot);
          }
          const result = yield* database.withPermit(
            Effect.gen(function* () {
              if (!current()) return;
              const context = yield* engine(project.config, project.directory);
              return yield* check.pipe(Effect.provideContext(context));
            }),
          );
          if (result && !result.insert && current())
            report.info = resultInfo(document, tokens, result.row);
        }).pipe(
          Effect.match({
            onSuccess: (): Diagnostic[] => [],
            onFailure: (error) => [diagnostic(document, error)],
          }),
        );
        void run(task, []).then((diagnostics) => {
          if (current()) {
            pendingReport.resolve(report);
            void connection.sendDiagnostics({
              uri,
              version,
              diagnostics: [
                ...report.issues.map((i) => i.diagnostic),
                ...diagnostics,
              ],
            });
          }
        });
      }, 180),
    );
  }
  documents.onDidChangeContent(({ document }) => schedule(document));
  documents.onDidClose(({ document: { uri } }) => {
    owners.delete(uri);
    clear(uri);
    void connection.sendDiagnostics({ uri, diagnostics: [] });
  });
  function refresh() {
    generation++;
    owners.clear();
    snapshots.clear();
    void run(
      database.withPermit(
        Effect.gen(function* () {
          snapshots.clear();
          for (const config of opened.keys()) yield* closeProject(config);
          opened.clear();
        }),
      ),
      undefined,
    );
    documents.all().forEach(schedule);
  }
  connection.onDidChangeWatchedFiles(({ changes }) => {
    // Saving an ordinary query must not replay the migration history.
    if (
      changes.some(
        ({ uri }) =>
          uri.startsWith("file:") &&
          (/\/tsconfig(?:\.[^/]+)?\.json$/.test(uri) ||
            [...opened.values()].some((directory) =>
              inside(directory, fileURLToPath(uri)),
            )),
      )
    )
      refresh();
  });
  documents.onDidSave(({ document }) => {
    if (owners.get(document.uri)?.migration) refresh();
  });

  const snapshotFor = Effect.fn("LSP.snapshot")(function* (uri: string) {
    const doc = documents.get(uri);
    if (!doc) return;
    const project = owner(doc.uri);
    if (!project || project.migration) return;
    const version = doc.version,
      epoch = generation;
    const current = () =>
      documents.get(doc.uri) === doc &&
      version === doc.version &&
      generation === epoch;
    const snapshot =
      snapshots.get(project.config) ??
      (yield* database.withPermit(
        Effect.gen(function* () {
          if (!current()) return;
          const cached = snapshots.get(project.config);
          if (cached) return cached;
          const context = yield* engine(project.config, project.directory);
          const tables = yield* catalog.pipe(Effect.provideContext(context));
          const built = yield* indexSchema(
            project.config,
            project.directory,
            tables,
          );
          if (current()) snapshots.set(project.config, built);
          return built;
        }),
      ));
    if (!snapshot || !current()) return;
    return snapshot;
  });
  const lookup = Effect.fn("LSP.lookup")(function* ({
    textDocument: { uri },
    position,
  }: TextDocumentPositionParams) {
    const doc = documents.get(uri);
    const snapshot = yield* snapshotFor(uri);
    if (!doc || !snapshot) return;
    const report = reports.get(uri);
    const result = yield* inspect(doc, position, snapshot);
    if (report === reports.get(uri)) return result;
  });
  connection.onCompletion((params, token) =>
    run(
      Effect.gen(function* () {
        if (token.isCancellationRequested) return [];
        const uri = params.textDocument.uri,
          doc = documents.get(uri);
        if (!doc) return [];
        const report = reports.get(uri);
        const snapshot = yield* snapshotFor(uri);
        if (!snapshot) return [];
        const item = yield* parameterCompletion(doc, params.position, snapshot);
        const items = item
          ? [item]
          : ((yield* inspect(doc, params.position, snapshot))?.completions() ??
            []);
        return report === reports.get(uri) && !token.isCancellationRequested
          ? items
          : [];
      }),
      [],
    ),
  );
  connection.onHover(async (params) => {
    const uri = params.textDocument.uri,
      doc = documents.get(uri);
    if (!doc || !owner(uri)) return null;
    const report = reports.get(uri);
    const select = await run(
      editorTokens(doc.getText()).pipe(
        Effect.map((tokens) => projection(tokens).select),
      ),
      undefined,
    );
    const at = Buffer.byteLength(
      doc.getText().slice(0, doc.offsetAt(params.position)),
    );
    if (select && select.begin <= at && at < select.end) {
      const result = await report?.promise;
      return report === reports.get(uri)
        ? (result?.info?.hover(params.position) ?? null)
        : null;
    }
    return run(
      lookup(params).pipe(Effect.map((result) => result?.hover ?? null)),
      null,
    );
  });
  connection.languages.inlayHint.on(
    async ({ textDocument: { uri }, range }) => {
      if (!hints) return [];
      const report = reports.get(uri);
      const result = await report?.promise;
      return report === reports.get(uri)
        ? (result?.info?.hints(range) ?? [])
        : [];
    },
  );
  connection.onCodeAction(async ({ textDocument, range, context }) => {
    const uri = textDocument.uri,
      doc = documents.get(uri),
      report = reports.get(uri);
    if (!doc || !report) return [];
    const result = await report.promise;
    if (!result || reports.get(uri) !== report) return [];
    const ref = await run(
      lookup({ textDocument, position: range.start }),
      undefined,
    );
    if (reports.get(uri) !== report) return [];
    return fixes(doc, range, result.issues, result.info, ref).filter(
      (action) =>
        !context.only ||
        context.only.some(
          (k) => action.kind === k || action.kind?.startsWith(k + "."),
        ),
    );
  });
  connection.onDefinition((params) =>
    run(
      lookup(params).pipe(Effect.map((result) => result?.definition ?? null)),
      null,
    ),
  );
  connection.onDocumentFormatting(({ textDocument }) =>
    run(
      Effect.gen(function* () {
        const doc = documents.get(textDocument.uri);
        if (!doc || !owner(doc.uri)) return [];
        return yield* format(doc).pipe(Effect.orElseSucceed(() => []));
      }),
      [],
    ),
  );
  connection.onShutdown(async () => {
    generation++;
    for (const uri of reports.keys()) clear(uri);
    await Promise.all(pending);

    await runtime.dispose();
  });
  documents.listen(connection);
  connection.listen();
}
