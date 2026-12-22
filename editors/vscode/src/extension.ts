import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  commands,
  workspace,
  RelativePattern,
  window,
  type WorkspaceFolder,
  type ExtensionContext,
} from "vscode";
import {
  LanguageClient,
  TransportKind,
  type ServerOptions,
} from "vscode-languageclient/node";

function server(folder: WorkspaceFolder): ServerOptions | undefined {
  const root = folder.uri.fsPath;
  const configured = workspace
    .getConfiguration("clickbox", folder.uri)
    .get<string>("executable");
  const options = { cwd: root };
  if (configured)
    return {
      command: resolve(root, configured),
      args: ["lsp"],
      options,
      transport: TransportKind.stdio,
    };
  const bin = join(root, "node_modules", ".bin", "clickbox");
  if (existsSync(bin) && process.platform !== "win32")
    return {
      command: bin,
      args: ["lsp"],
      options,
      transport: TransportKind.stdio,
    };
  // A source checkout has no installed CLI shim at its root.
  for (const base of [
    join(root, "node_modules", "clickbox-cli"),
    join(root, "packages", "cli"),
  ]) {
    const entry = join(base, "dist", "index.js");
    if (
      existsSync(entry) &&
      existsSync(join(base, "package.json")) &&
      JSON.parse(readFileSync(join(base, "package.json"), "utf8")).name ===
        "clickbox-cli"
    )
      return {
        command: "node",
        args: [entry, "lsp"],
        options,
        transport: TransportKind.stdio,
      };
  }
}

const clients = new Map<string, () => Promise<void>>();
let pending = Promise.resolve();
async function stop() {
  const running = [...clients.values()];
  clients.clear();
  await Promise.all(running.map((dispose) => dispose()));
}
function restart(explicit = false) {
  pending = pending
    .then(async () => {
      await stop();
      if (!workspace.isTrusted) return;
      for (const folder of workspace.workspaceFolders ?? []) {
        if (folder.uri.scheme !== "file") continue;
        const options = server(folder);
        if (!options) continue;
        const pattern = folder.uri.fsPath.replaceAll("\\", "/") + "/**/*.sql";
        const watcher = workspace.createFileSystemWatcher(
          new RelativePattern(folder, "**/{tsconfig*.json,*.sql}"),
        );
        const client = new LanguageClient("clickbox", "Clickbox SQL", options, {
          workspaceFolder: folder,
          initializationOptions: {
            inlayHints: workspace
              .getConfiguration("clickbox", folder.uri)
              .get("inlayHints", true),
            performanceHints: workspace
              .getConfiguration("clickbox", folder.uri)
              .get("performanceHints", true),
          },
          documentSelector: [{ scheme: "file", language: "sql", pattern }],
          synchronize: { fileEvents: watcher },
        });
        clients.set(folder.uri.toString(), async () => {
          watcher.dispose();
          await client.dispose();
        });
        await client.start();
      }
      if (explicit && !clients.size)
        void window.showWarningMessage(
          "Install the Clickbox CLI in this workspace or set clickbox.executable.",
        );
    })
    .catch((error) => {
      void window.showErrorMessage("Clickbox SQL: " + String(error));
    });
  return pending;
}

export function activate(context: ExtensionContext) {
  context.subscriptions.push(
    commands.registerCommand("clickbox.restart", () => restart(true)),
    workspace.onDidChangeWorkspaceFolders(() => restart()),
    workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("clickbox")) void restart();
    }),
  );
  return restart();
}
export async function deactivate() {
  await pending;
  await stop();
}
