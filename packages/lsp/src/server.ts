import { diagnostic as analysisDiagnostic } from "@clickbox/analyzer/diagnostics";
import { editorTokens, projection } from "@clickbox/core/lexer";
import {
  fixes,
  performanceWarnings,
  parameterCompletion,
  resultInfo,
  warnings,
  type Warning,
} from "./assistance.ts";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { platform, type Platform } from "@clickbox/core/platform";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";

import * as Semaphore from "effect/Semaphore";
import { InvalidQuery, prepareDiagnostic } from "@clickbox/analyzer";
import { catalog } from "@clickbox/analyzer/catalog";
import {
  performanceNotes,
  performanceQuery,
  type PerformanceQuery,
  type ProbeTable,
  probeTables,
  tableKeys,
  type Keys,
} from "@clickbox/analyzer/performance";
import { createProber } from "@clickbox/analyzer/prober";
import { joinProfile } from "@clickbox/analyzer/query";
import {
  Projects,
  closeProject,
  engineFor,
  mapperProject,
  sourceError,
  rootsFor,
  inside,
  openProject,
} from "@clickbox/analyzer/project";
import { parseSql } from "@clickbox/core/parser";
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

function projectFor(root: string, uri: string) {
  if (!uri.startsWith("file:")) return;
  const path = fileURLToPath(uri);
  if (!inside(root, path)) return;
  const nearest = mapperProject(dirname(path));
  if (!nearest?.directory || !inside(root, nearest.path)) return;
  const { directory } = nearest;
  return {
    config: nearest.path,
    directory,
    migration: [
      directory,
      resolve(directory, "../schema"),
      resolve(directory, "../external"),
    ].some((d) => inside(d, path)),
  };
}

function diagnostic(doc: TextDocument, error: unknown): Diagnostic {
  const { code, message, span } = analysisDiagnostic(error);
  return {
    severity: DiagnosticSeverity.Error,
    source: "clickbox",
    code,
    message,
    range: span
      ? byteRange(doc, span.start, span.start + span.length)
      : { start: doc.positionAt(0), end: doc.positionAt(doc.getText().length) },
  };
}

export function start() {
  const connection = createConnection(process.stdin, process.stdout);
  const documents = new TextDocuments(TextDocument);
  const runtime = ManagedRuntime.make(Layer.merge(platform, Projects.layer));

  const timers = new Map<string, NodeJS.Timeout>();
  const opened = new Map<string, string[]>();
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
  // Read together, because switching projects replays the whole schema.
  type Details = { schema: string; keys: Keys; probe: readonly ProbeTable[] };
  const details = new WeakMap<Snapshot, Details>();
  // Schemas whose details failed to load. Another try would block as long.
  const unreadable = new Set<string>();
  // The probe holds one schema. Another project's must wait for its answers.
  const probing = Semaphore.makeUnsafe(1);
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
      const project = mapperProject(dirname(config), config);
      if (project?.invalidSource)
        return yield* new InvalidQuery({ cause: sourceError });
      const source = project?.source;
      // Register before reading so saves during the initial load also invalidate it.
      opened.set(config, rootsFor(directory, source, config));
      yield* openProject(config, config, directory, source);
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
  let performance = true;
  const prober = createProber();
  connection.onInitialize((params) => {
    const options: unknown = params.initializationOptions;
    hints = !(
      options &&
      typeof options === "object" &&
      "inlayHints" in options &&
      options.inlayHints === false
    );
    performance = !(
      options &&
      typeof options === "object" &&
      "performanceHints" in options &&
      options.performanceHints === false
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
    let query: PerformanceQuery | undefined;
    let published = false;
    const current = () =>
      reports.get(uri) === pendingReport &&
      document.version === version &&
      epoch === generation;
    function publish(diagnostics: Diagnostic[] = []) {
      if (!current()) return Promise.resolve();
      published = true;
      pendingReport.resolve(report);
      return connection
        .sendDiagnostics({
          uri,
          version,
          diagnostics: [
            ...report.issues.map((i) => i.diagnostic),
            ...diagnostics,
          ],
        })
        .catch(() => {});
    }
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
          yield* database.withPermit(
            Effect.gen(function* () {
              if (!current()) return;
              const context = yield* engine(project.config, project.directory);
              const result = yield* check.pipe(Effect.provideContext(context));
              if (result.kind !== "query" || !current()) return;
              report.info = resultInfo(document, tokens, result.row);
              // The reads below block this process, so finish writing first.
              yield* Effect.promise(() => publish());
              const schema = (yield* Projects).schemaIdentity(project.config);
              if (!performance || !schema || unreadable.has(schema)) return;
              // Nothing waits for this but notes, and the engine is ready now.
              query = yield* Effect.gen(function* () {
                const found = yield* performanceQuery(sql);
                if (found)
                  yield* detailsOf(
                    project,
                    yield* readSnapshot(project, current),
                  );
                return found;
              }).pipe(
                Effect.orElseSucceed(() => {
                  unreadable.add(schema);
                  return undefined;
                }),
              );
            }),
          );
        }).pipe(
          Effect.match({
            onSuccess: (): Diagnostic[] => [],
            onFailure: (error) => [diagnostic(document, error)],
          }),
        );
        void run(task, []).then(async (diagnostics) => {
          if (!published) void publish(diagnostics);
          if (!query || !current()) return;
          const notes = await run(
            notesFor(document, query, current).pipe(
              Effect.orElseSucceed(() => []),
            ),
            [],
          );
          if (!notes.length || !current()) return;
          report.issues.push(...notes);
          void publish();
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
  function refresh(uris: string[]) {
    const paths = uris
      .filter((uri) => uri.startsWith("file:"))
      .map((uri) => fileURLToPath(uri));
    const all = paths.some((path) => /tsconfig(?:\.[^/]+)?\.json$/.test(path));
    const affected = new Set(
      [...opened]
        .filter(
          ([, roots]) =>
            all ||
            roots.some((root) => paths.some((path) => inside(root, path))),
        )
        .map(([config]) => config),
    );
    if (!all && !affected.size) return;
    if (all) {
      generation++;
      owners.clear();
    }
    for (const config of affected) snapshots.delete(config);
    void run(
      database.withPermit(
        Effect.gen(function* () {
          for (const config of affected) {
            snapshots.delete(config);
            yield* closeProject(config);
            opened.delete(config);
          }
        }),
      ),
      undefined,
    );
    for (const doc of documents.all()) {
      const project = owner(doc.uri);
      if (all || (project && affected.has(project.config))) schedule(doc);
    }
  }
  connection.onDidChangeWatchedFiles(({ changes }) =>
    refresh(changes.map((c) => c.uri)),
  );
  documents.onDidSave(({ document }) => refresh([document.uri]));

  type Project = { config: string; directory: string };
  // The caller holds the database permit for this and detailsOf.
  const readSnapshot = Effect.fn("LSP.readSnapshot")(function* (
    project: Project,
    current: () => boolean,
  ) {
    const cached = snapshots.get(project.config);
    if (cached) return cached;
    const context = yield* engine(project.config, project.directory);
    const tables = yield* catalog.pipe(Effect.provideContext(context));
    const built = yield* indexSchema(project.config, project.directory, tables);
    if (current()) snapshots.set(project.config, built);
    return built;
  });
  // Only for replayed schemas. A live database gets no extra requests.
  const detailsOf = Effect.fn("LSP.details")(function* (
    project: Project,
    snapshot: Snapshot,
  ) {
    const cached = details.get(snapshot);
    if (cached) return cached;
    if (snapshots.get(project.config) !== snapshot) return;
    // Check first, because the engine may have to replay the schema.
    const schema = (yield* Projects).schemaIdentity(project.config);
    if (!schema || unreadable.has(schema)) return;
    const context = yield* engine(project.config, project.directory);
    const read = yield* Effect.all({
      schema: Effect.succeed(schema),
      keys: tableKeys,
      probe: probeTables,
    }).pipe(
      Effect.provideContext(context),
      Effect.tapError(() => Effect.sync(() => unreadable.add(schema))),
    );
    details.set(snapshot, read);
    return read;
  });
  const snapshotFor = Effect.fn("LSP.snapshot")(function* (uri: string) {
    const doc = documents.get(uri);
    if (!doc) return;
    const project = owner(doc.uri);
    if (!project || project.migration) return;
    const version = doc.version,
      report = reports.get(uri),
      epoch = generation;
    const current = () =>
      reports.get(uri) === report &&
      documents.get(doc.uri) === doc &&
      version === doc.version &&
      generation === epoch;
    const snapshot =
      snapshots.get(project.config) ??
      (yield* database.withPermit(
        Effect.gen(function* () {
          if (current()) return yield* readSnapshot(project, current);
        }),
      ));
    if (!snapshot || !current()) return;
    return snapshot;
  });
  const notesFor = Effect.fn("LSP.performance")(function* (
    doc: TextDocument,
    query: PerformanceQuery,
    current: () => boolean,
  ) {
    const project = owner(doc.uri);
    const snapshot = project && snapshots.get(project.config);
    const found = snapshot && details.get(snapshot);
    if (!found) return [];
    const { schema, keys, probe } = found;
    const notes = yield* performanceNotes(
      query,
      snapshot.tables,
      keys,
      (queries) =>
        probing.withPermit(
          Effect.gen(function* () {
            if (!current()) return;
            prober.open(schema, probe, joinProfile());
            return yield* Effect.promise(() => prober.explain(schema, queries));
          }),
        ),
    );
    return performanceWarnings(doc, notes);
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
      Effect.gen(function* () {
        const result = yield* lookup(params);
        if (!result?.hover) return null;
        const project = owner(uri);
        const projects = yield* Projects;
        if (
          !result.sorted ||
          !project ||
          !projects.schemaIdentity(project.config)
        )
          return result.hover;
        const snapshot = yield* snapshotFor(uri);
        const found =
          snapshot &&
          (details.get(snapshot) ??
            (yield* database
              .withPermit(detailsOf(project, snapshot))
              .pipe(Effect.orElseSucceed(() => undefined))));
        const key = found?.keys.get(result.sorted)?.sorting;
        if (!key) return result.hover;
        const { range, contents } = result.hover;
        return {
          range,
          contents: {
            ...contents,
            value: contents.value + "\nSorting key: " + key,
          },
        };
      }),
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
    const closed = prober.close();
    await Promise.all(pending);
    await closed;

    await runtime.dispose();
  });
  documents.listen(connection);
  connection.listen();
}
