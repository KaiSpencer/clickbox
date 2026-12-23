import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import { loadModule } from "@clickbox/core/platform";
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { writeFileSync } from "node:fs";
import { refusal } from "@clickbox/migrations/encoding";
import { config } from "../config.ts";
import { project, discover } from "../discovery.ts";
import { pullRequestBase, revision } from "../git.ts";
import { schemaDirectory, snapshot, workload } from "./workload.ts";
import { run } from "./engine.ts";
import { summary, markdown } from "./report.ts";
import { pullRequest } from "../github.ts";
import { notify, jobSummary } from "./github.ts";
import { init } from "./init.ts";

export const benchmark = (args: string[]) =>
  Effect.gen(function* () {
    const { values: v, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        project: { type: "string", short: "p" },
        compare: { type: "string" },
        head: { type: "string" },
        schema: { type: "string" },
        html: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
        "no-comment": { type: "boolean" },
        "fail-on-regression": { type: "boolean" },
        "fail-on-change": { type: "boolean" },
        github: { type: "boolean" },
        fixture: { type: "string" },
        params: { type: "string" },
      },
    });
    if (v.help) {
      console.log(
        "clickbox bench [init [--github] | query.sql] [-p project] [--schema dir] [--compare ref [--head ref]] [--json] [--html file] [--fail-on-regression] [--fail-on-change] [--no-comment] [--fixture table.sql --params json]",
      );
      return;
    }
    const creating = positionals[0] === "init";
    if (positionals.length > 1 || (!creating && v.github))
      throw Error("Expected bench init [--github] or bench [query.sql]");
    const pr = creating ? undefined : pullRequest();
    if (
      v.compare === "" ||
      v.head === "" ||
      (v.head && v.compare === undefined && !pr)
    )
      throw Error("Expected --compare <base> [--head <candidate>]");
    // Not the comparison that this pull request is about.
    const other = !!v.head || (!!v.compare && v.compare !== pr?.base.sha);
    const skip = other || !!v["no-comment"];
    yield* notify(
      pr,
      "⏳ **Running benchmarks** · Results for this commit are pending.",
      skip,
    );
    yield* Effect.gen(function* () {
      const target = project(v.project, true);
      const cfg = yield* config(target.root);
      if (cfg.migrations) target.migrations = cfg.migrations;
      const options = cfg.benchmarks ?? {};
      const dir = resolve(target.root, options.directory ?? "benchmarks");
      const directory = v.schema
        ? resolve(v.schema)
        : schemaDirectory(target.migrations);
      if (creating)
        return yield* init(
          target.root,
          dir,
          directory,
          discover(target, [], options.directory),
          !!v.github,
        );
      const ref =
        v.compare ??
        (pr &&
          pullRequestBase(
            target.root,
            pr,
            v.head,
            "pass --compare <revision>",
          ));
      const file = positionals[0] ? resolve(positionals[0]) : undefined;
      const work = yield* workload(dir, file, v.fixture, v.params);
      const head = snapshot(target.root, directory, work.tests, v.head);
      const refused = refusal(head.strays);
      if (refused) throw refused;
      const missing = head.queries.findIndex((sql) => sql === undefined);
      if (missing >= 0)
        throw Error(
          "Missing query at " + v.head + ": " + work.tests[missing]!.file,
        );
      const base = ref
        ? snapshot(target.root, directory, work.tests, ref)
        : undefined;
      const r = yield* run(
        work,
        head,
        base,
        options.iterations ?? 10,
        options.warmup ?? 2,
      );
      const items = summary(r, options);
      if (v.html) {
        const { render } = yield* loadModule(() => import("./html.ts"));
        writeFileSync(v.html, yield* render(r, items));
      }
      const message = markdown(r, items);
      // Only GitHub reports name the commits. A new local branch may have none.
      const measured =
        base?.commit && process.env.GITHUB_ACTIONS === "true"
          ? {
              base: base.commit,
              head: head.commit ?? revision(target.root, "HEAD"),
            }
          : undefined;
      jobSummary(other ? undefined : pr, message, measured);
      if (v.json)
        console.log(
          JSON.stringify({
            schemaVersion: 1,
            ...r,
            revisions: {
              base: base?.commit ?? null,
              head: head.commit ?? null,
            },
            summary: items,
          }),
        );
      else console.log(message);
      yield* notify(pr, message, skip, measured);
      if (
        ((v["fail-on-regression"] || options.failOnRegression) &&
          items.some((x) => x.regression)) ||
        r.cases.some(
          (c) =>
            c.changed &&
            (v["fail-on-change"] ||
              options.failOnChange ||
              c.results === "equal"),
        )
      )
        process.exitCode = 1;
    }).pipe(
      Effect.onError(() =>
        notify(
          pr,
          "❌ **Benchmark could not complete.** See the workflow log for details.",
          skip,
        ),
      ),
    );
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        console.error(Cause.pretty(cause));
        process.exitCode = 2;
      }),
    ),
  );
