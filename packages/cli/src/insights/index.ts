import { DatabaseError } from "@clickbox/core";
import { sourceHash } from "@clickbox/mapper/source-hash";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { config } from "../config.ts";
import {
  discover,
  display,
  InputError,
  NoQueries,
  project,
  selects,
} from "../discovery.ts";
import { warning } from "../server-version.ts";
import { history } from "./history.ts";
import { LogError, readLog } from "./log.ts";
import { isOrder, period, summarize, text } from "./report.ts";

const usage =
  "Usage: clickbox insights [query.sql] [--since <period>] [--by time|rows|bytes|memory] [--limit <n>] [--cluster <name>] [--untagged] [-p, --project <directory|tsconfig>] [--json]\n\nRanks the project's SQL files by what they cost on the server in CLICKBOX_URL, from its query log. Name one file to see each of its versions. With --untagged, lists the queries that belong to no file instead. Reads one server, or all servers of a cluster with --cluster. A period is a number of hours or days, such as 12h or 7d. Changes nothing on the server.";

function options(args: string[]) {
  let values, positionals;
  try {
    ({ values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        project: { type: "string", short: "p" },
        since: { type: "string", default: "7d" },
        by: { type: "string", default: "time" },
        limit: { type: "string", default: "20" },
        cluster: { type: "string" },
        untagged: { type: "boolean" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    }));
  } catch {
    throw new InputError(usage);
  }
  if (positionals.length > 1) throw new InputError(usage);
  if (positionals.length && values.untagged)
    throw new InputError(
      "Name a file or use --untagged, not both. Untagged queries belong to no file.",
    );
  const { since, by, limit } = values;
  const seconds = period(since);
  if (seconds === undefined)
    throw new InputError(
      "Expected --since as hours or days, such as 12h or 7d, up to 366d",
    );
  if (!isOrder(by))
    throw new InputError("Expected --by time, rows, bytes or memory");
  if (!/^[1-9]\d{0,3}$/.test(limit))
    throw new InputError("Expected --limit from 1 to 9999");
  // It is part of messages, so it has to be one that can be shown.
  if (
    values.cluster !== undefined &&
    !/^[^\p{C}]{1,200}$/u.test(values.cluster)
  )
    throw new InputError("Expected --cluster with the name of a cluster");
  return { ...values, by, seconds, limit: Number(limit), path: positionals[0] };
}

const run = Effect.fn("Insights.run")(function* (args: string[]) {
  const { help, json, path, ...values } = options(args);
  if (help) return usage;
  const url = process.env.CLICKBOX_URL;
  if (!url)
    throw new InputError("Set CLICKBOX_URL to the server to read the log of");
  const target = project(values.project);
  const settings = yield* config(target.root).pipe(
    Effect.mapError(() => new InputError("Invalid clickbox.config.ts")),
  );
  if (settings.migrations) target.migrations = settings.migrations;
  const benchmarks = settings.benchmarks?.directory;
  // Files with the same text share a hash.
  const files = new Map<string, string[]>();
  let found: Iterable<string> = [];
  try {
    found = discover(target, [], benchmarks);
  } catch (error) {
    // The only query of a project can be the deleted one that was named.
    if (path === undefined || !(error instanceof NoQueries)) throw error;
  }
  for (const file of found) {
    const hash = sourceHash(readFileSync(file, "utf8"));
    const same = files.get(hash);
    if (same) same.push(display(target.root, file));
    else files.set(hash, [display(target.root, file)]);
  }
  const log = yield* readLog(
    values.seconds,
    values.cluster,
    values.untagged ? values.by : undefined,
  );
  // The connection worked, so the URL is valid. Leave out its credentials.
  const { host } = new URL(url);
  const current = new Set([...files.values()].flat());
  const file = path && display(target.root, resolve(path));
  let only = file === undefined ? undefined : [file];
  // Other files can have had the text of a current one, so Git is needed even
  // when every tag matches the working tree.
  const isQuery = selects(target, benchmarks);
  const past =
    log.usage.some((u) => u.hash) || (file !== undefined && !current.has(file))
      ? history(target.root, (name) => current.has(name) || isQuery(name))
      : undefined;
  // A name that exists means that file, not one that had the name before.
  if (file !== undefined && !current.has(file)) {
    const names = past?.names.get(file);
    if (!names)
      throw new InputError(
        `${file} is not a SQL file of this project` +
          (past?.missing
            ? `. Its history can be incomplete, because ${past.missing}.`
            : ", now or in your checkout's history."),
      );
    // The files that had this name have others now.
    only = [...names].sort();
  }
  const insights = summarize(log, files, { ...values, host, only }, past);
  for (const message of new Set(log.servers.map((s) => warning(s.version))))
    if (message) console.error("Clickbox: " + message);
  if (json) return JSON.stringify(insights);
  const tagged = log.usage.reduce((ms, u) => ms + (u.hash ? u.totalMs : 0), 0);
  return text(insights, {
    tagged,
    now: Math.max(...log.servers.map((s) => s.now)),
    only,
    listUntagged: values.untagged,
  });
});

function failure(error: unknown) {
  if (error instanceof NoQueries)
    return {
      code: "CB3001",
      message:
        "Found no SQL files in this project. Run the command in your application's directory, or name its tsconfig.json with --project.",
    };
  if (error instanceof InputError)
    return { code: "CB3001", message: error.message };
  return {
    code: "CB3002",
    message:
      error instanceof LogError
        ? error.message
        : error instanceof DatabaseError && error.operation === "connect"
          ? // Never name unknown parameters. A password with an unescaped & in
            // it ends up as one.
            "Cannot use CLICKBOX_URL. Check its format and parameters, and that special characters in the password are escaped."
          : "Could not read the query log.",
  };
}

export const insights = (args: string[]) =>
  Effect.suspend(() => run(args)).pipe(
    Effect.scoped,
    Effect.map((output) => {
      console.log(output);
      return 0;
    }),
    Effect.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
      return Effect.sync(() => {
        const error = failure(Cause.squash(cause));
        // Usage errors are reported in the requested form too.
        if (args.includes("--json"))
          console.log(JSON.stringify({ version: 1, error }));
        else console.error("error " + error.code + " " + error.message);
        return 2;
      });
    }),
  );
