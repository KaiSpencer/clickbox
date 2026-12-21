import { Effect, Stream } from "effect";
import { ChildProcess } from "effect/process";

export const capture = (
  file: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv = {},
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const child = yield* ChildProcess.make(file, args, {
        cwd,
        env,
        extendEnv: true,
      });
      return yield* Effect.all(
        {
          status: child.exitCode,
          stdout: child.stdout.pipe(Stream.decodeText, Stream.mkString),
          stderr: child.stderr.pipe(Stream.decodeText, Stream.mkString),
        },
        { concurrency: "unbounded" },
      );
    }),
  );
