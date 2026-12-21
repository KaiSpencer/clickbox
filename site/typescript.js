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
  return {
    files,
    service,
    module,
    diagnostics,
    touch: () => version++,
  };
}
