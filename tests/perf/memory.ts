import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createMessageConnection } from "vscode-jsonrpc/node.js";
import { stats } from "./metrics.ts";

// macOS ps reports RSS including shared mappings. Use the kernel's physical
// footprint (rusage_info_v0). Keep other platforms' RSS explicitly separate.
function memory(pid: number) {
  const bytes =
    process.platform === "darwin"
      ? Number(
          execFileSync("python3", [
            "-c",
            `
import ctypes as c, sys
usage = (c.c_uint64 * 12)()
if c.CDLL('/usr/lib/libproc.dylib').proc_pid_rusage(int(sys.argv[1]), 0, c.byref(usage)):
    raise RuntimeError("proc_pid_rusage failed")
print(usage[9])
`,
            String(pid),
          ]),
        )
      : Number(execFileSync("ps", ["-o", "rss=", "-p", String(pid)])) * 1024;
  assert(bytes > 0);
  return bytes / 1024 / 1024;
}

const remote = process.argv.includes("--remote");
if (remote)
  assert(process.env.CLICKBOX_URL, "Set CLICKBOX_URL for the remote fixture");
const fileName = resolve("e2e/queries/get_events.sql");
const content = readFileSync(fileName, "utf8");
const textDocument = { uri: pathToFileURL(fileName).href };
const projectHandle = "bench";
// Measure the editor executables under plain Node. Nub injects its own
// preload and compiler cache into subprocesses of workspace scripts.
const env: NodeJS.ProcessEnv = {
  ...process.env,
  CLICKBOX_URL: remote ? process.env.CLICKBOX_URL : "",
};
delete env.NODE_OPTIONS;
delete env.NODE_COMPILE_CACHE;
function launch(...args: string[]) {
  const child = spawn(process.execPath, args, {
    stdio: ["pipe", "pipe", "inherit"],
    env,
  });
  const rpc = createMessageConnection(child.stdout, child.stdin);
  rpc.listen();
  return { child, rpc };
}

async function sample() {
  const start = performance.now();
  const mapper = launch("packages/mapper/dist/server.js");
  const server = launch("packages/cli/dist/index.js", "lsp");
  const timeout = setTimeout(() => {
    mapper.child.kill();
    server.child.kill();
  }, 30000);
  try {
    await Promise.all([
      mapper.rpc.sendRequest("initialize", { protocolVersion: 1 }),
      server.rpc.sendRequest("initialize", {
        processId: process.pid,
        rootUri: pathToFileURL(process.cwd()).href,
        capabilities: {},
      }),
    ]);
    await mapper.rpc.sendRequest("openProject", {
      projectHandle,
      configFileName: resolve("e2e/tsconfig.json"),
    });
    await server.rpc.sendNotification("initialized", {});
    const readyMs = performance.now() - start;
    const result = await mapper.rpc.sendRequest<{ text: string }>("transform", {
      projectHandle,
      fileName,
      content,
    });
    assert.match(result.text, /bigint/);
    const validated = Promise.withResolvers<void>();
    server.rpc.onNotification(
      "textDocument/publishDiagnostics",
      ({ diagnostics }) => {
        if (diagnostics.length)
          validated.reject(new Error("Unexpected fixture diagnostics"));
        else validated.resolve();
      },
    );
    await server.rpc.sendNotification("textDocument/didOpen", {
      textDocument: {
        ...textDocument,
        version: 1,
        languageId: "sql",
        text: content,
      },
    });
    await Promise.race([
      validated.promise,
      new Promise<never>((_, reject) =>
        server.rpc.onClose(() =>
          reject(Error("Server closed before diagnostics")),
        ),
      ),
    ]);
    const hover = await server.rpc.sendRequest<{ contents: { value: string } }>(
      "textDocument/hover",
      { textDocument, position: { line: 1, character: 7 } },
    );
    assert.match(hover.contents.value, /workspace_id/);
    const fields = await server.rpc.sendRequest<{ label: string }[]>(
      "textDocument/completion",
      { textDocument, position: { line: 0, character: 8 } },
    );
    assert(fields.some((field) => field.label === "workspace_id"));
    const mapperMiB = memory(mapper.child.pid!);
    const lspMiB = memory(server.child.pid!);
    await mapper.rpc.sendRequest("closeProject", { projectHandle });
    await server.rpc.sendRequest("shutdown");
    await server.rpc.sendNotification("exit");
    return { readyMs, mapperMiB, lspMiB, totalMiB: mapperMiB + lspMiB };
  } finally {
    clearTimeout(timeout);
    for (const { child, rpc } of [mapper, server]) {
      rpc.dispose();
      child.stdin.end();
      if (child.exitCode === null) child.kill();
    }
  }
}
const runs: Awaited<ReturnType<typeof sample>>[] = [];
for (let i = 0; i < 3; i++) runs.push(await sample());
const median = (key: keyof (typeof runs)[number]) =>
  stats(runs.map((run) => run[key])).p50;
console.log(
  JSON.stringify(
    {
      mode: remote ? "remote" : "embedded",
      metric: process.platform === "darwin" ? "physical footprint" : "RSS",
      runs,
      median: {
        readyMs: median("readyMs"),
        mapperMiB: median("mapperMiB"),
        lspMiB: median("lspMiB"),
        totalMiB: median("totalMiB"),
      },
    },
    null,
    2,
  ),
);
