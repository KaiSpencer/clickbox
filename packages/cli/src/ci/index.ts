import { Projects } from "@clickbox/analyzer/project";
import { platform } from "@clickbox/core/platform";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { appendFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { pullRequest } from "../bench/github.ts";
import { config } from "../config.ts";
import { InputError, project } from "../discovery.ts";
import { mergeBase, mergedBase, revision } from "../git.ts";
import { collect } from "./collect.ts";
import { markdown, reviewKinds, status } from "./report.ts";

const usage =
  "Usage: clickbox ci [--base <revision>] [-p, --project <directory|tsconfig>] [--fail-on " +
  reviewKinds.join(",") +
  "] [--json]";

function options(args: string[]) {
  try {
    const { values } = parseArgs({
      args,
      options: {
        project: { type: "string", short: "p" },
        base: { type: "string" },
        "fail-on": { type: "string", multiple: true },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
    const failOn = (values["fail-on"] ?? []).flatMap((v) => v.split(","));
    if (
      values.base !== "" &&
      failOn.every((kind) => reviewKinds.some((known) => known === kind))
    )
      return { ...values, failOn };
  } catch {
    // Report the usage instead.
  }
  throw new InputError(usage);
}

function commits(root: string, base: string | undefined) {
  if (base) {
    let tip;
    try {
      tip = revision(root, base);
    } catch {
      throw new InputError("Unknown revision " + base + " for --base.");
    }
    return { base: mergeBase(root, tip, "HEAD"), tip };
  }
  const pr = pullRequest();
  if (!pr)
    throw new InputError(
      "Pass --base <revision>, such as --base main. Only pull_request workflows know their base.",
    );
  const merged = mergedBase(root, pr);
  return merged
    ? { base: merged, tip: merged }
    : { base: mergeBase(root, pr.base.sha, "HEAD"), tip: pr.base.sha };
}

const run = Effect.fn("CI.run")(function* (args: string[]) {
  const values = options(args);
  if (values.help) {
    console.log(usage);
    return 0;
  }
  const target = project(values.project);
  const settings = yield* config(target.root);
  if (settings.migrations) target.migrations = settings.migrations;
  if (
    !existsSync(target.migrations) &&
    !existsSync(resolve(target.migrations, "../schema"))
  )
    throw new InputError(
      "Expected migrations in " +
        target.migrations +
        ", or saved definitions in a schema directory beside it.",
    );
  const range = commits(target.root, values.base);
  const fs = yield* FileSystem.FileSystem;
  const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "clickbox-ci-" });
  const report = yield* collect(
    target,
    range,
    scratch,
    settings.benchmarks?.directory,
  );
  const text = markdown(report);
  console.log(values.json ? JSON.stringify(report) : text);
  if (process.env.GITHUB_ACTIONS === "true" && process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + "\n");
  return status(report, values.failOn);
});

export const ci = (args: string[]) =>
  Effect.suspend(() => run(args)).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(platform, Projects.layer)),
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        const error = Cause.squash(cause);
        console.error(error instanceof Error ? error.message : String(error));
        return 2;
      }),
    ),
  );
