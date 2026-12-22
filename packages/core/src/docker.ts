import { spawn } from "node:child_process";
import * as Effect from "effect/Effect";
import { image } from "../../clickbox/src/testing/docker.ts";

/** The pinned reference server. */
export { image };

/**
 * Run a Docker command and return what it prints.
 *
 * Docker finishes a command that it has accepted even if we stop waiting, so an
 * interrupt must not make us lose track of the result. For the same reason the
 * client gets its own process group: Ctrl+C in a terminal reaches the whole
 * group and would end it halfway.
 */
export const docker = (...args: string[]) =>
  Effect.uninterruptible(
    Effect.callback<string, Error>((resume) => {
      const child = spawn("docker", args, {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const output = { stdout: "", stderr: "" };
      for (const stream of ["stdout", "stderr"] as const)
        child[stream].setEncoding("utf8").on("data", (data: string) => {
          output[stream] += data;
        });
      child.on("error", (error) =>
        resume(Effect.fail(Error("Cannot run docker: " + error.message))),
      );
      child.on("close", (code) =>
        resume(
          code === 0
            ? Effect.succeed(output.stdout.trim())
            : Effect.fail(
                Error("docker " + args[0] + " failed: " + output.stderr.trim()),
              ),
        ),
      );
    }),
  );
