import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createMessageConnection } from "vscode-jsonrpc/node.js";

export async function sqlService() {
  const child = spawn(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      "../packages/cli/dist/index.js",
      "lsp",
    ],
    {
      stdio: ["pipe", "pipe", "inherit"],
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        NODE_PATH: resolve("node_modules"),
      },
    },
  );
  const rpc = createMessageConnection(child.stdout, child.stdin);
  rpc.onNotification("textDocument/publishDiagnostics", () => {});
  rpc.onNotification("window/logMessage", ({ message }) =>
    console.error(message),
  );
  rpc.listen();
  const rootUri = pathToFileURL(resolve("../e2e")).href;
  const uri = rootUri + "/queries/get_events.sql";
  await rpc.sendRequest("initialize", {
    rootUri,
    processId: process.pid,
    capabilities: {},
  });
  await rpc.sendNotification("initialized", {});
  let version = 0,
    previous;
  async function request(sql, method, at) {
    if (sql !== previous) {
      version++;
      if (version === 1)
        await rpc.sendNotification("textDocument/didOpen", {
          textDocument: { uri, version, languageId: "sql", text: sql },
        });
      else
        await rpc.sendNotification("textDocument/didChange", {
          textDocument: { uri, version },
          contentChanges: [{ text: sql }],
        });
      previous = sql;
    }
    const lines = sql.split("\n");
    const offset = (p) =>
      lines.slice(0, p.line).reduce((n, s) => n + s.length + 1, 0) +
      p.character;
    function send(index) {
      const prefix = sql.slice(0, index).split("\n");
      return rpc.sendRequest("textDocument/" + method, {
        textDocument: { uri },
        position: { line: prefix.length - 1, character: prefix.at(-1).length },
      });
    }
    if (method === "completion")
      return (await send(at)).map(({ label, detail, textEdit }) => ({
        label,
        detail,
        from: offset(textEdit.range.start),
        to: offset(textEdit.range.end),
        apply: textEdit.newText,
      }));
    const nodes = [];
    const positions =
      at === undefined ? [...sql.matchAll(/\b\w+/g)].map((m) => m.index) : [at];
    for (const index of positions) {
      const hover = await send(index);
      if (!hover?.range) continue;
      const start = offset(hover.range.start);
      nodes.push({
        type: "hover",
        start,
        length: offset(hover.range.end) - start,
        text: hover.contents.value,
      });
    }
    return nodes;
  }
  // Keep each request paired with its own document version across tabs.
  let tail = Promise.resolve();
  return {
    query(...args) {
      const result = tail.then(() => request(...args));
      tail = result.catch(() => {});
      return result;
    },
    close() {
      rpc.dispose();
      child.kill();
    },
  };
}
