import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { loadModule } from "@clickbox/core/platform";
import { projectArgs, projectCommands } from "./args.ts";
import { format } from "node:util";

// What a project command may read about its caller. The defaults describe the
// current process.
export class Caller extends Context.Reference<{
  /** Base for config discovery and relative arguments. */
  readonly cwd: string | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** A person can answer a question on stdin. */
  readonly prompt: boolean;
  /** A person is reading progress on stderr. */
  readonly progress: boolean;
}>("clickbox-cli/Caller", {
  defaultValue: () => ({
    cwd: undefined,
    env: process.env,
    prompt: !!process.stdin.isTTY,
    progress: !!process.stderr.isTTY,
  }),
}) {}

export type Invocation = {
  /** Arguments after `clickbox`, for example ["schema", "diff", "--json"]. */
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
};

/**
 * Run a migrate, schema or backfill command inside this process, with the same
 * code as the executable. Internal: signals, module loading, stream handling
 * and the process exit code belong to the executable and need a subprocess.
 * chDB allows one embedded data directory per process, so callers must not
 * overlap commands that replay a schema.
 */
export const executeCommand = Effect.fn("CLI.executeCommand")(function* ({
  argv,
  cwd,
  env,
}: Invocation) {
  if (!projectCommands.includes(argv[0] ?? ""))
    return yield* Effect.die(
      new Error("Run clickbox " + argv[0] + " as a subprocess."),
    );
  const { migrate } = yield* loadModule(() => import("./migrate.ts")).pipe(
    Effect.orDie,
  );
  const output = { stdout: "", stderr: "" };
  const write =
    (stream: keyof typeof output) =>
    (...args: readonly unknown[]) => {
      output[stream] += format(...args) + "\n";
    };
  const exitCode = yield* migrate(projectArgs(argv)).pipe(
    Effect.provideService(Caller, { cwd, env, prompt: false, progress: false }),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromEnvRecord(env),
    ),
    Effect.provideService(Console.Console, {
      ...globalThis.console,
      log: write("stdout"),
      info: write("stdout"),
      warn: write("stderr"),
      error: write("stderr"),
    }),
  );
  return { exitCode, ...output };
});
