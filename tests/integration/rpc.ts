import { once } from "node:events";
import { spawn } from "node:child_process";
import { Effect } from "effect";
import { createMessageConnection } from "vscode-jsonrpc/node.js";

// vscode-jsonrpc requires Node streams. Register cleanup before setting up RPC.
export const rpcServer = Effect.fn(function* (
  args: string[],
  env: NodeJS.ProcessEnv = {},
  file = process.execPath,
  cwd = process.cwd(),
) {
  const { child, closed, started } = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const child = spawn(file, args, { cwd, env: { ...process.env, ...env } });
      const closed = new Promise<number | null>((resolve) =>
        child.once("close", resolve),
      );
      return { child, closed, started: once(child, "spawn") };
    }),
    ({ child, closed }) =>
      Effect.promise(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        return closed;
      }),
  );
  yield* Effect.tryPromise(() => started);
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    stderr += text;
  });
  const rpc = yield* Effect.acquireRelease(
    Effect.sync(() => createMessageConnection(child.stdout, child.stdin)),
    (rpc) => Effect.sync(() => rpc.dispose()),
  );
  return {
    child,
    rpc,
    exit: Effect.promise(() => closed),
    stderr: () => stderr.trim(),
    request: <A = unknown>(method: string, ...params: unknown[]) =>
      Effect.tryPromise(() => rpc.sendRequest<A>(method, ...params)),
    notify: (method: string, ...params: unknown[]) =>
      Effect.tryPromise(() => rpc.sendNotification(method, ...params)),
  };
});
