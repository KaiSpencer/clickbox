import { spawn } from "node:child_process";
import { resolve } from "node:path";
import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
} from "vscode-jsonrpc/node.js";
import { createTwoslasher } from "twoslash";
import ts from "typescript";
import { readFileSync } from "node:fs";
const twoslash = createTwoslasher({
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    strict: true,
    types: [],
    allowArbitraryExtensions: true,
  },
  handbookOptions: { noErrorValidation: true },
});
// Resolve the static client examples against the workspace's actual client and service.
export const workspaceTwoslash = createTwoslasher({
  vfsRoot: resolve("../e2e"),
  compilerOptions: {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.Preserve,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    skipLibCheck: true,
    allowImportingTsExtensions: true,
    noEmit: true,
  },
});
export const query = readFileSync(
  "../packages/clickbox/src/index.ts",
  "utf8",
).match(/export interface Query<P, R> \{[^}]+\}/)[0];
export async function mapper() {
  const proc = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", "../packages/cli/dist/server.js"],
    {
      stdio: ["pipe", "pipe", "inherit"],
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        NODE_PATH: resolve("node_modules"),
        CLICKBOX_MODE: "offline",
      },
    },
  );
  const rpc = createMessageConnection(
    new StreamMessageReader(proc.stdout),
    new StreamMessageWriter(proc.stdin),
  );
  rpc.listen();
  const send = (method, params) =>
    rpc.sendRequest(method, { projectHandle: "demo", ...params });
  await send("openProject", {
    configFileName: resolve("../e2e/tsconfig.json"),
  });
  return {
    close() {
      rpc.dispose();
      proc.kill();
    },
    transform: (content) => send("transform", { content }),
    async infer(sql, code, { workspace = false } = {}) {
      const { text, diagnostics } = await send("transform", { content: sql });
      if (diagnostics?.length) return { error: diagnostics[0].messageText };
      const result = workspace
        ? workspaceTwoslash(code, "ts", {
            extraFiles: { "get_events.sql.ts": text },
          })
        : twoslash(code, "ts", {
            extraFiles: {
              "get_events.sql.ts": text.replace(
                'import type { Query } from "clickbox";',
                "type ClickHouseClient = unknown; type Fields = Record<string,string>;" +
                  query,
              ),
              "client.d.ts": "declare const client: unknown;",
            },
          });
      const source = ts.createSourceFile(
        "query.ts",
        text,
        ts.ScriptTarget.Latest,
      );
      const row = source.statements.find(
        (s) => ts.isTypeAliasDeclaration(s) && s.name.text === "Row",
      );
      if (!row) return { error: "Expected a SELECT query." };
      return {
        row: row.type.members
          .map((m) => m.getText(source).replace(/^"(\w+)":/, "$1:"))
          .join(" "),
        nodes: result.nodes.map(({ type, start, length, text }) => ({
          type,
          start,
          length,
          text,
        })),
      };
    },
  };
}
