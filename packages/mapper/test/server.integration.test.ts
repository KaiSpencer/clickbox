import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMessageConnection } from "vscode-jsonrpc/node.js";
import { expect, onTestFinished, test } from "vitest";

type Opened = {
  watchedFiles: string[];
  optionDiagnostics: { path: string[]; messageText: string; code: number }[];
};
type Transformed = { text: string; diagnostics?: { messageText: string }[] };

function server(env: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "clickbox-mapper-"));
  mkdirSync(join(root, "schema"));
  writeFileSync(
    join(root, "schema/events.sql"),
    "CREATE TABLE events (id UInt32) ENGINE=Memory",
  );
  const child = spawn(process.execPath, ["packages/cli/dist/server.js"], {
    stdio: ["pipe", "pipe", "ignore"],
    env: { ...process.env, CLICKBOX_URL: "", ...env },
  });
  const rpc = createMessageConnection(child.stdout, child.stdin);
  rpc.listen();
  onTestFinished(async () => {
    const exit = once(child, "exit");
    child.kill();
    await exit;
    rmSync(root, { recursive: true, force: true });
  });
  const open = (projectHandle: string, source: string) =>
    rpc.sendRequest<Opened>("openProject", {
      projectHandle,
      configFileName: join(root, "tsconfig.json"),
      options: { source },
    });
  const transform = (projectHandle: string, content: string) =>
    rpc.sendRequest<Transformed>("transform", { projectHandle, content });
  return { child, rpc, open, transform };
}

test("reports a mistyped source on the option and keeps serving other projects", async () => {
  const { child, open, transform } = server();
  const expected =
    "Expected clickbox-cli options.source to be desired, history or live";
  expect(await open("typo", "desire")).toMatchObject({
    watchedFiles: [],
    optionDiagnostics: [{ path: ["source"], messageText: expected, code: 1 }],
  });
  const failed = await transform("typo", "SELECT id FROM events");
  expect(failed.diagnostics?.[0]?.messageText).toContain(expected);
  const valid = await open("valid", "desired");
  expect(valid.optionDiagnostics).toEqual([]);
  expect(valid.watchedFiles.at(-1)).toMatch(/membership$/);
  const typed = await transform("valid", "SELECT id FROM events");
  expect(typed.diagnostics ?? []).toEqual([]);
  expect(typed.text).toContain("id");
  expect(child.exitCode).toBeNull();
});

test("opens a saved schema without a writable temporary directory", async () => {
  const { child, rpc, open } = server({
    TMPDIR: join(tmpdir(), "clickbox-missing-" + crypto.randomUUID()),
  });
  const opened = await open("p", "desired");
  expect(opened.optionDiagnostics).toEqual([]);
  expect(opened.watchedFiles.some((f) => f.endsWith("events.sql"))).toBe(true);
  expect(opened.watchedFiles.some((f) => f.endsWith("membership"))).toBe(false);
  await expect(rpc.sendRequest("unknown", {})).rejects.toThrow(
    "Unsupported method: unknown",
  );
  expect(await rpc.sendRequest("initialize", {})).toMatchObject({
    diagnosticSource: "clickbox",
  });
  expect(child.exitCode).toBeNull();
});
