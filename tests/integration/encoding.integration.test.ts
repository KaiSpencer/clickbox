import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect } from "effect";
import { dirname, join } from "node:path";
import { projectCommands } from "../../packages/cli/src/args.ts";
import {
  benchmark,
  cli,
  events,
  first,
  read,
  repository,
} from "./ci-fixture.ts";
import { capture } from "./process.ts";

const job = ["plan", "status", "run", "pause", "resume", "resolve", "reverify"];
/** What `clickbox <command> --help` has to list, with the arguments it needs. */
const actions: Record<string, Record<string, string[]>> = {
  migrate: {
    adopt: [],
    apply: [],
    check: [],
    create: ["x"],
    generate: ["x"],
    init: [],
    plan: [],
    rebase: ["20260101000000_initial"],
    resolve: ["x"],
    revert: ["20260101000000_initial"],
    status: [],
  },
  schema: {
    accept: ["--confirm", "x"],
    diff: [],
    pull: ["--external", "--table", "events"],
    push: ["--confirm", "x"],
    restore: ["--confirm", "x"],
  },
  backfill: {
    create: "x --view v --from 0 --to 9".split(" "),
    ...Object.fromEntries(job.map((name) => [name, ["x"]])),
  },
  // Not in the usage yet.
  rebuild: Object.fromEntries(
    ["run", "status", "pause", "resume", "resolve", "restart"].map((name) => [
      name,
      ["events"],
    ]),
  ),
};
/** The tests of `check`, `ci`, `dev` and `explain` cover those. */
const others = [
  "bench",
  "check",
  "ci",
  "dev",
  "explain",
  "init",
  "insights",
  "lsp",
];

it.live(
  "every project command refuses a file that is not UTF-8 before it does anything",
  () =>
    Effect.gen(function* () {
      const { fs, project, git, write } = yield* repository({
        [first]: events,
        [read]: "SELECT id FROM events",
      });
      const bad = "schema/deep/events.sql";
      yield* fs.makeDirectory(dirname(join(project, bad)), { recursive: true });
      yield* fs.writeFile(join(project, bad), Buffer.of(0x0a, 0xff));
      const state = git("status", "--porcelain", "-uall", "--ignored");
      const before = yield* state;
      const run = (args: string[]) =>
        capture(process.execPath, [cli, ...args], project, {
          CLICKBOX_URL: "http://default:secret@127.0.0.1:1",
          // In CI, bench would look for the base commit of the pull request.
          GITHUB_ACTIONS: "false",
        });

      // A new command has to be added here.
      const usage = yield* run(["--help"]);
      const listed = [...usage.stdout.matchAll(/clickbox ([a-z]+)/g)];
      expect([...new Set(listed.map(([, name]) => name))].sort()).toEqual(
        [...others, ...projectCommands].filter((c) => c !== "rebuild").sort(),
      );
      const help = (yield* run(["migrate", "--help"])).stdout;
      const names = (command: string) =>
        [...help.matchAll(RegExp(`^clickbox ${command} ([a-z |]+)`, "gm"))]
          .flatMap(([, found]) => found!.split("|"))
          .map((name) => name.trim().split(" ")[0]!);
      expect({
        migrate: [
          ...new Set([...help.matchAll(/^ {2}([a-z]+) /gm)].map((m) => m[1])),
        ].sort(),
        schema: [...new Set(names("schema"))].sort(),
        backfill: names("backfill").sort(),
      }).toEqual({
        migrate: Object.keys(actions.migrate!).sort(),
        schema: Object.keys(actions.schema!).sort(),
        backfill: Object.keys(actions.backfill!).sort(),
      });

      const commands = projectCommands.flatMap((command) =>
        Object.entries(actions[command]!).map(([action, args]) => [
          command,
          action,
          ...args,
        ]),
      );
      const results = yield* Effect.forEach(
        commands,
        (args) =>
          run(args).pipe(
            Effect.map(({ status, stderr }) => [
              args.join(" "),
              status,
              stderr.split(" is not UTF-8.")[0],
            ]),
          ),
        { concurrency: 4 },
      );
      expect(results).toEqual(
        commands.map((args) => [
          args.join(" "),
          1,
          bad + ": The byte 0xFF at line 2, column 1",
        ]),
      );
      expect(yield* state).toBe(before);

      // These need a query first.
      yield* write(benchmark);
      const bench = yield* run(["bench"]);
      expect(bench.status).toBe(2);
      expect(bench.stderr).toContain(bad + ": The byte 0xFF at line 2");
      const insights = yield* run(["insights", read, "--suggest"]);
      expect(insights.status).toBe(2);
      expect(insights.stderr).toContain(bad + ": The byte 0xFF at line 2");
    }).pipe(Effect.provide(NodeServices.layer)),
  120_000,
);
