import { Projects } from "@clickbox/analyzer/project";
import { readable } from "@clickbox/core/exact";
import { platform } from "@clickbox/core/platform";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { appendFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { config } from "../config.ts";
import { InputError, project } from "../discovery.ts";
import { mergeBase, mergedBase, revision } from "../git.ts";
import { pullRequest } from "../github.ts";
import { hasBenchmarks, prepare } from "./benchmarks.ts";
import { collect } from "./collect.ts";
import { publish, type Message } from "./comment.ts";
import { init } from "./init.ts";
import {
  benchmarkKinds,
  markdown,
  quiet,
  reviewKinds,
  status,
} from "./report.ts";

const kinds: readonly string[] = [...reviewKinds, ...benchmarkKinds];
const usage =
  "Usage: clickbox ci [init] [--base <revision>] [-p, --project <directory|tsconfig>] [--fail-on " +
  kinds.join(",") +
  "] [--skip bench] [--html <file>] [--no-comment] [--json]";

function options(args: string[]) {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        project: { type: "string", short: "p" },
        base: { type: "string" },
        "fail-on": { type: "string", multiple: true },
        skip: { type: "string", multiple: true },
        html: { type: "string" },
        "no-comment": { type: "boolean" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
    const list = (all: string[] = []) => all.flatMap((v) => v.split(","));
    const failOn = list(values["fail-on"]);
    const creating = positionals[0] === "init";
    // Only the project matters for a workflow.
    const { project: _, help: __, ...others } = values;
    if (
      values.base !== "" &&
      values.html !== "" &&
      failOn.every((kind) => kinds.includes(kind)) &&
      list(values.skip).every((part) => part === "bench") &&
      positionals.length === (creating ? 1 : 0) &&
      !(creating && Object.keys(others).length)
    )
      return { ...values, failOn, creating };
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
  if (values.creating) {
    const target = project(values.project);
    const { benchmarks } = yield* config(target.root);
    init(target, hasBenchmarks(target.root, benchmarks));
    return 0;
  }
  const event = pullRequest();
  // Another base is not what the pull request is about.
  const pr =
    values["no-comment"] || (values.base && values.base !== event?.base.sha)
      ? undefined
      : event;
  return yield* review(values, (message) => publish(pr, message)).pipe(
    Effect.onError(() =>
      publish(pr, {
        text: "## Clickbox: could not check this pull request\n\nSee the workflow log.",
        create: true,
      }),
    ),
  );
});

const review = Effect.fn("CI.review")(function* (
  values: ReturnType<typeof options>,
  post: (message: Message) => Effect.Effect<void>,
) {
  const target = project(values.project);
  const settings = yield* config(target.root);
  if (settings.migrations) target.migrations = settings.migrations;
  const range = commits(target.root, values.base);
  const fs = yield* FileSystem.FileSystem;
  const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "clickbox-ci-" });
  const report = yield* collect(
    target,
    range,
    scratch,
    settings.benchmarks?.directory,
  );
  const benchmarks =
    !values.skip && hasBenchmarks(target.root, settings.benchmarks);
  const measured = {
    base: range.base,
    head: revision(target.root, "HEAD"),
  };
  let table: string | undefined;
  const json = () => JSON.stringify(report, readable);
  const text = () => markdown(JSON.parse(json()) as typeof report, table);
  if (benchmarks && (report.problems.length || status(report, []) === 2))
    report.unchecked.push({
      part: "Benchmarks",
      reason: "They run once the rest of the report has no problems.",
      failed: false,
    });
  else if (benchmarks)
    yield* Effect.gen(function* () {
      const measure = yield* prepare(target, settings.benchmarks, range.base);
      if (!measure) {
        table = "Not measured, because nothing that they use changed.";
        return;
      }
      table = "⏳ Running. This comment is updated when they finish.";
      yield* post({ text: text(), create: true, benchmarks, measured });
      const result = yield* measure(values.html);
      report.benchmarks = result.report;
      table = result.text;
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          // The details can contain SQL, which does not belong in a comment.
          console.error(Cause.pretty(cause));
          table = undefined;
          report.unchecked.push({
            part: "Benchmarks",
            reason: "They could not run. The error is in the log.",
            failed: true,
          });
        }),
      ),
    );
  console.log(values.json ? json() : text());
  if (process.env.GITHUB_ACTIONS === "true" && process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, text() + "\n");
  yield* post({ text: text(), create: !quiet(report), benchmarks, measured });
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
