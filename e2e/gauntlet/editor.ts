import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { rpcServer } from "../../tests/integration/rpc.ts";
import { cli } from "../fixtures.ts";

type Found = readonly { readonly message: string }[] | undefined;

// One SQL file open in `clickbox lsp`.
export const openEditor = Effect.fn("Gauntlet.editor")(function* (
  dir: string,
  path: string,
  env: NodeJS.ProcessEnv = {},
) {
  const { child, stderr, rpc, request, notify } = yield* rpcServer(
    [cli, "lsp"],
    env,
    process.execPath,
    dir,
  );
  const reports = new Map<number, Found>();
  rpc.onNotification(
    "textDocument/publishDiagnostics",
    ({ version, diagnostics }) => reports.set(version, diagnostics),
  );
  rpc.listen();
  const uri = (file: string) => pathToFileURL(join(dir, file)).href;
  const textDocument = { uri: uri(path) };
  let version = 0;
  yield* request("initialize", {
    processId: process.pid,
    rootUri: uri(""),
    capabilities: {},
  });
  yield* notify("initialized", {});
  return {
    child,
    stderr,
    edit: (text: string) =>
      ++version === 1
        ? notify("textDocument/didOpen", {
            textDocument: { ...textDocument, languageId: "sql", version, text },
          })
        : notify("textDocument/didChange", {
            textDocument: { ...textDocument, version },
            contentChanges: [{ text }],
          }),
    // Waits for the report on the last edit.
    diagnostics: (
      check: (found: ReturnType<typeof expect.poll<Found>>) => Promise<void>,
    ) =>
      Effect.promise(() =>
        check(expect.poll(() => reports.get(version), { timeout: 10_000 })),
      ),
    hover: (line: number) =>
      request<{ contents: { value: string } } | null>("textDocument/hover", {
        textDocument,
        position: { line, character: 2 },
      }).pipe(Effect.map((result) => result?.contents.value)),
  };
});
