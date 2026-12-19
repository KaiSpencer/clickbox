import { snapshotAnalysis } from "./snapshot.ts";
import { joinProfile } from "./query.ts";
import * as FileSystem from "effect/FileSystem";
import { createHash } from "node:crypto";
import { getTsconfig, parseTsconfig } from "get-tsconfig";
import { dirname, relative, isAbsolute, resolve } from "node:path";
import { AnalysisEngine } from "@clickbox/core";
import { localAnalysis } from "@clickbox/migrations/local";
import {
  discover,
  externalSteps,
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

export function inside(root: string, path: string) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && !/^\.\.(?:[\\/]|$)/.test(rel);
}
const isMapper = Schema.is(
  Schema.Struct({
    package: Schema.Literal("clickbox-cli"),
    options: Schema.optional(MapperOptions),
  }),
);

export function mapperProject(root: string, file?: string) {
  const result = file
    ? { path: file, config: parseTsconfig(file) }
    : getTsconfig(root);
  if (!result) return;
  const entries: unknown =
    "contentMappers" in result.config
      ? result.config.contentMappers
      : undefined;
  const mapper = Array.isArray(entries) ? entries.find(isMapper) : undefined;
  return {
    ...result,
    directory: mapper
      ? migrationDirectory(result.path, mapper.options)
      : undefined,
  };
}

type Mode = "auto" | "offline" | "live";
const makeProjects = Effect.gen(function* () {
  const owner = yield* Effect.scope;
  const projects = new Map<
    string,
    {
      snapshot?: { path: string; source: string };
      steps?: MigrationSteps;
      identity?: string;
      error?: Error;
    }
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
  const closeProject = Effect.fn("Project.close")(function* (key: string) {
    projects.delete(key);
    if (active?.key === key) {
      yield* Scope.close(active.scope, Exit.void);
      active = undefined;
    }
  });

  const openProject = Effect.fn("Project.open")(function* (
    key: string,
    config: string,
    directory: string,
    mode: Mode = "auto",
  ) {
    const profile = JSON.stringify([
      process.env.CLICKBOX_JOIN_USE_NULLS,
      process.env.CLICKBOX_SAMPLES,
    ]);
    const root = migrationDirectory(config, { migrations: directory });
    if (mode === "live" || (mode === "auto" && process.env.CLICKBOX_URL)) {
      yield* closeProject(key);
      projects.set(key, {});
      return {
        configIdentity:
          "remote-" +
          createHash("sha256")
            .update(profile)
            .update(process.env.CLICKBOX_URL ?? "")
            .digest("hex"),
        watchedFiles: [],
      };
    }
    const watchedFiles: string[] = [];
    const result = yield* Effect.result(
      Effect.gen(function* () {
        if (process.env.CLICKBOX_SCHEMA) {
          const path = resolve(dirname(config), process.env.CLICKBOX_SCHEMA);
          watchedFiles.push(path);
          const fs = yield* FileSystem.FileSystem;
          const source = yield* fs.readFileString(path).pipe(
            Effect.mapError(
              () =>
                new InvalidMigration({
                  path,
                  reason: "Cannot read CLICKBOX_SCHEMA",
                }),
            ),
          );
          return {
            snapshot: { path, source },
            steps: undefined,
            digest: createHash("sha256")
              .update(profile)
              .update(path)
              .update(source)
              .digest("hex"),
          };
        }
        const groups = yield* discover(root);
        watchedFiles.push(...groups.flat().map((file) => resolve(root, file)));
        const external = yield* externalSteps(root);
        watchedFiles.push(
          ...external.map((s) => resolve(root, s.path.split("#")[0]!)),
        );
        const steps = [...external, ...(yield* readSteps(root, groups))];
        return {
          snapshot: undefined,
          steps,
          digest: createHash("sha256")
            .update(profile)
            .update(JSON.stringify(steps))
            .digest("hex"),
        };
      }),
    );
    if (result._tag === "Failure") {
      const failure = result.failure;
      const error =
        failure instanceof InvalidMigration
          ? failure.message
          : "Cannot load " + root + ": " + String(failure);
      yield* closeProject(key);
      projects.set(key, {
        error: failure instanceof InvalidMigration ? failure : new Error(error),
      });
      return { configIdentity: error, watchedFiles };
    }
    const configIdentity = "embedded-" + result.success.digest;
    if (projects.get(key)?.identity !== configIdentity) {
      yield* closeProject(key);
      projects.set(key, {
        steps: result.success.steps,
        snapshot: result.success.snapshot,
        identity: configIdentity,
      });
    }
    return { configIdentity, watchedFiles };
  });

  const engineFor = Effect.fn("Project.engine")(function* (key: string) {
    if (active?.key === key) return active.context;
    const project = projects.get(key);
    if (!project || project.error)
      return yield* Effect.fail(
        project?.error ?? new Error("Unknown Clickbox project"),
      );
    if (active) {
      yield* Scope.close(active.scope, Exit.void);
      active = undefined;
    }
    const join = yield* Effect.try({
      try: joinProfile,
      catch: () =>
        new InvalidMigration({
          path: "CLICKBOX_JOIN_USE_NULLS",
          reason: "Expected 0 or 1",
        }),
    });
    const samples = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
    )(process.env.CLICKBOX_SAMPLES ?? "{}").pipe(
      Effect.mapError(
        () =>
          new InvalidMigration({
            path: "CLICKBOX_SAMPLES",
            reason: "Expected a JSON object of strings",
          }),
      ),
    );
    const scope = yield* Scope.fork(owner);
    const layer: Layer.Layer<AnalysisEngine, Error> = project.snapshot
      ? snapshotAnalysis(project.snapshot.path, project.snapshot.source, join)
      : project.steps
        ? localAnalysis(project.steps, join)
        : AnalysisEngine.remote(join);
    const context = yield* Layer.buildWithScope(layer, scope).pipe(
      Effect.mapError((error) => {
        if (error instanceof InvalidMigration) {
          project.error = error;
        }
        return error;
      }),
      Effect.onError(() => Scope.close(scope, Exit.void)),
    );
    const configured = Context.add(context, AnalysisEngine, {
      ...Context.get(context, AnalysisEngine),
      samples,
    });
    active = { key, scope, context: configured };
    return configured;
  });

  return {
    openProject,
    closeProject,
    engineFor,
    migrationSources: (key: string) =>
      projects.get(key)?.steps?.filter((step) => step.kind === "create") ?? [],
  };
});
export class Projects extends Context.Service<
  Projects,
  Effect.Success<typeof makeProjects>
>()("@clickbox/Projects") {
  static layer = Layer.effect(Projects)(makeProjects);
}
export const openProject = (
  key: string,
  config: string,
  directory: string,
  mode?: Mode,
) => Projects.use((p) => p.openProject(key, config, directory, mode));
export const closeProject = (key: string) =>
  Projects.use((p) => p.closeProject(key));
export const engineFor = (key: string) => Projects.use((p) => p.engineFor(key));
