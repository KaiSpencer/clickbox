import ts from "typescript";

// One in-memory TypeScript project. Application code is type-checked, never run.
export function typeChecker(lib, contracts) {
  const files = new Map([
    ["/lib.d.ts", lib],
    ["/client.d.ts", "declare const client: unknown;"],
  ]);
  let version = 0;
  const service = ts.createLanguageService({
    getCompilationSettings: () => ({
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      strict: true,
      types: [],
      skipLibCheck: true,
    }),
    getScriptFileNames: () => [...files.keys()],
    getScriptVersion: (path) =>
      path.endsWith(".d.ts") ? "0" : String(version),
    getScriptSnapshot: (path) =>
      files.has(path)
        ? ts.ScriptSnapshot.fromString(files.get(path))
        : undefined,
    getCurrentDirectory: () => "/",
    getDefaultLibFileName: () => "/lib.d.ts",
    fileExists: (path) => files.has(path),
    readFile: (path) => files.get(path),
    readDirectory: () => [],
  });
  const module = (text) => text.replace(/^import .*$/m, contracts);
  function diagnostics(file) {
    return [
      ...service.getSyntacticDiagnostics(file),
      ...service.getSemanticDiagnostics(file),
    ].map((d) => ({
      start: d.start,
      length: d.length,
      code: d.code,
      text: ts.flattenDiagnosticMessageText(d.messageText, "\n"),
    }));
  }
  // Check each caller against the modules generated from the candidate schema.
  // A caller whose SQL has no contract is skipped, not reported as passing.
  function callers(project, modules) {
    for (const path of [...files.keys()])
      if (path.startsWith("/project/")) files.delete(path);
    for (const [file, text] of Object.entries(modules))
      files.set("/project/" + file + ".ts", module(text));
    const entries = [...project].filter(([p]) => p.endsWith(".ts"));
    for (const [path, code] of entries) files.set("/project/" + path, code);
    version++;
    return Object.fromEntries(
      entries.map(([path]) => {
        const sql = path.replace(/\.ts$/, ".sql");
        return [
          path,
          modules[sql] === undefined
            ? { sql, skipped: "The SQL has no valid contract." }
            : { sql, diagnostics: diagnostics("/project/" + path) },
        ];
      }),
    );
  }
  return {
    files,
    service,
    module,
    diagnostics,
    callers,
    touch: () => version++,
  };
}
