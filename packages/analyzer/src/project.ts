import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { AnalysisEngine } from "@clickbox/core";
import { localAnalysis } from "@clickbox/migrations/local";
import {
  discover,
  readSteps,
  InvalidMigration,
  type MigrationSteps,
} from "@clickbox/migrations/source";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";

export const MapperOptions = Schema.Struct({
  migrations: Schema.optional(Schema.String),
});
export const migrationDirectory = (
  config: string,
  options?: typeof MapperOptions.Type,
) => resolve(dirname(config), options?.migrations ?? "migrations");

const projects = new Map<
  string,
  { steps?: MigrationSteps; identity?: string; error?: string }
>();
// libchdb permits one active session per process. The RPC stream is serial.
// Switching projects releases the previous session and rebuilds on demand.
let active:
  | {
      key: string;
      scope: Scope.Closeable;
      context: Context.Context<AnalysisEngine>;
    }
  | undefined;
export const closeProject = Effect.fn("Project.close")(function* (key: string) {
  projects.delete(key);
  if (active?.key === key) {
    yield* Scope.close(active.scope, Exit.void);
    active = undefined;
  }
});

export const openProject = Effect.fn("Project.open")(function* (
  key: string,
  root: string,
) {
  if (process.env.CLICKBOX_URL) {
    yield* closeProject(key);
    projects.set(key, {});
    return {
      configIdentity:
        "remote-" +
        createHash("sha256").update(process.env.CLICKBOX_URL).digest("hex"),
      watchedFiles: [],
    };
  }
  const watchedFiles: string[] = [];
  const result = yield* Effect.result(
    Effect.gen(function* () {
      const groups = yield* discover(root);
      watchedFiles.push(...groups.flat().map((file) => resolve(root, file)));
      const steps = yield* readSteps(root, groups);
      return {
        steps,
        digest: createHash("sha256")
          .update(JSON.stringify(steps))
          .digest("hex"),
      };
    }),
  );
  if (result._tag === "Failure") {
    const failure = result.failure;
    const error =
      failure instanceof InvalidMigration
        ? failure.path + ": " + failure.reason
        : "Cannot load " + root + ": " + String(failure);
    yield* closeProject(key);
    projects.set(key, { error });
    return { configIdentity: error, watchedFiles };
  }
  const configIdentity = "embedded-" + result.success.digest;
  if (projects.get(key)?.identity !== configIdentity) {
    yield* closeProject(key);
    projects.set(key, {
      steps: result.success.steps,
      identity: configIdentity,
    });
  }
  return { configIdentity, watchedFiles };
});

export const engineFor = Effect.fn("Project.engine")(function* (key: string) {
  if (active?.key === key) return active.context;
  const project = projects.get(key);
  if (!project || project.error)
    return yield* Effect.fail(
      new Error(project?.error ?? "Unknown Clickbox project"),
    );
  if (active) {
    yield* Scope.close(active.scope, Exit.void);
    active = undefined;
  }
  const scope = yield* Scope.fork(yield* Effect.scope);
  const layer: Layer.Layer<AnalysisEngine, Error> = project.steps
    ? localAnalysis(project.steps)
    : AnalysisEngine.remote;
  const context = yield* Layer.buildWithScope(layer, scope).pipe(
    Effect.mapError((error) => {
      if (error instanceof InvalidMigration) {
        project.error = error.path + ": " + error.reason;
        return new Error(project.error);
      }
      return error;
    }),
    Effect.onError(() => Scope.close(scope, Exit.void)),
  );
  active = { key, scope, context };
  return context;
});

export const migrationSources = (key: string) =>
  projects.get(key)?.steps?.filter((step) => step.kind === "create") ?? [];
