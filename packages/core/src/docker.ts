import { spawn } from "node:child_process";
import type { Writable } from "node:stream";
import * as Effect from "effect/Effect";
import { image } from "../../clickbox/src/testing/docker.ts";

/** The pinned reference server. */
export { image };

const run = (args: readonly string[], held?: Writable) =>
  Effect.uninterruptible(
    Effect.callback<string, Error>((resume) => {
      const child = spawn("docker", args, {
        detached: true,
        stdio: ["ignore", "pipe", "pipe", ...(held ? [held] : [])],
      });
      const output = { stdout: "", stderr: "" };
      child.stdout!.setEncoding("utf8").on("data", (data: string) => {
        output.stdout += data;
      });
      child.stderr!.setEncoding("utf8").on("data", (data: string) => {
        output.stderr += data;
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

/**
 * Run a Docker command and return what it prints.
 *
 * Docker finishes a command that it has accepted even if we stop waiting, so an
 * interrupt must not make us lose track of the result. For the same reason the
 * client gets its own process group: Ctrl+C in a terminal reaches the whole
 * group and would end it halfway.
 */
export const docker = (...args: string[]) => run(args);

/**
 * Keep using the current Docker context in this process and those it starts,
 * even if somebody switches to another one meanwhile. `DOCKER_HOST` wins over a
 * context, and nobody can change it from outside.
 */
export const pinContext = Effect.suspend(() =>
  process.env.DOCKER_HOST
    ? Effect.void
    : docker("context", "inspect", "--format", "{{.Name}}").pipe(
        Effect.map((name) => {
          process.env.DOCKER_CONTEXT = name;
        }),
        // Without contexts there is nothing to switch. If Docker does not work
        // at all, the first real command says so.
        Effect.ignore,
      ),
);

/**
 * The same, but the client also keeps `held` open. Whoever reads the other end
 * sees it close only after both this process and the client have ended.
 */
export const dockerHolding = (held: Writable, ...args: string[]) =>
  held.destroyed
    ? Effect.fail(Error("The process that cleans up after a crash has ended."))
    : run(args, held);
