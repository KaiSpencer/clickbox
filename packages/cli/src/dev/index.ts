import { pinContext } from "@clickbox/core/docker";
import { platform, question } from "@clickbox/core/platform";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { makeRunMain } from "effect/Runtime";
import { existsSync, realpathSync } from "node:fs";
import { constants } from "node:os";
import { basename, dirname } from "node:path";
import { parseArgs } from "node:util";
import { config } from "../config.ts";
import { project } from "../discovery.ts";
import { readsTerminal, start } from "./child.ts";
import {
  belongings,
  containerName,
  list,
  pull,
  remove,
  running,
  serverImage,
  startServer,
  stopped,
  stopServer,
} from "./container.ts";
import { settled, sourceOf, take, using } from "./files.ts";
import { guard, startGuard } from "./guard.ts";
import { acquire, lockPath } from "./lock.ts";
import { readSeeds, seedKey } from "./seeds.ts";
import {
  consequences,
  explain,
  follow,
  forget,
  objects,
  offerKey,
  pause,
  report,
  resetRequests,
  say,
} from "./loop.ts";
import {
  apply,
  complete,
  connected,
  database,
  desired,
  ready,
  Unfinished,
  verify,
} from "./schema.ts";

const usage = `Usage: clickbox dev [--reset] [--reset-on-change] [-- command]
       clickbox dev url | list
       clickbox dev remove [--yes]

  Starts a local ClickHouse in Docker for this project, creates the objects in
  schema/, or in migrations/ if there is no schema/, and loads the rows in seed/.
  The command after -- runs with CLICKBOX_URL set to that database. Saved changes
  that delete or rewrite no rows are applied at once. For any other change it
  explains why and waits. Ctrl+C stops the server and keeps its data.

  --reset            Delete all local rows and create the database again
  --reset-on-change  Do that for every schema change that needs a new database

  url      Print the address of the running database
  list     Show the development databases on this machine
  remove   Delete this project's container and data

This never connects to the database in CLICKBOX_URL.`;

const settings = Effect.fn("Dev.settings")(function* () {
  const cwd = process.cwd();
  const { migrations, dev } = yield* config(cwd);
  const directory =
    migrations ??
    (yield* Effect.try({
      try: () => project().migrations,
      catch: (error) => error as Error,
    }));
  const parent = dirname(directory);
  if (!existsSync(parent))
    return yield* Effect.fail(Error("Missing directory " + parent));
  // Two paths to one checkout must share its server.
  return { migrations: directory, root: realpathSync(parent), dev };
});

const locked = Effect.fn("Dev.locked")(function* (root: string) {
  if (!(yield* acquire(lockPath(root))))
    return yield* Effect.fail(
      Error("clickbox dev is already running for " + root + "."),
    );
});

/** When to delete all local rows: at the start, or for a change that must. */
type Resets = { readonly now: boolean; readonly onChange: boolean };
const again =
  " Run clickbox dev --reset to delete all local rows and create it again.";

const serve = Effect.fn("Dev.serve")(function* (
  environment: NodeJS.ProcessEnv,
  resets: Resets,
  command: readonly string[],
  forward: { to?: (signal: NodeJS.Signals) => void },
) {
  const { migrations, root, dev } = yield* settings();
  yield* locked(root);
  const source = sourceOf(migrations);
  yield* say(
    "Using the definitions in " +
      (source === "schema" ? "schema" : basename(migrations)) +
      "/",
  );
  // Check the definitions before anything starts.
  let files = yield* settled(migrations, source);
  let wanted = yield* desired(migrations, source).pipe(using(files));
  const notes = new Set(wanted.notes);
  for (const note of notes) yield* say(note);
  const image = serverImage(dev?.version);
  const guarding = yield* startGuard;
  yield* pull(image.image, guarding.owns);

  let container: string | undefined;
  yield* Effect.addFinalizer(() =>
    container
      ? stopServer(container).pipe(
          Effect.catch((error) =>
            say(
              error.message +
                ". ClickHouse may still be running. Stop it with docker stop " +
                containerName(root) +
                ".",
            ),
          ),
        )
      : Effect.void,
  );
  yield* say("Starting ClickHouse " + image.release);
  const server = yield* Effect.uninterruptible(
    startServer(root, image, {
      pipe: guarding.pipe,
      claim: (id) => {
        container = id;
        guarding.owns({ container: id });
      },
    }),
  );
  if (server.moved)
    yield* say("The previous port was in use, so the address changed.");
  const died = stopped(server.id).pipe(
    Effect.andThen(
      Effect.fail(
        Error(
          "The ClickHouse container stopped. See docker logs " +
            containerName(root) +
            ".",
        ),
      ),
    ),
  );

  // With a command the terminal is the command's to read.
  const keys =
    command.length || !readsTerminal() ? undefined : yield* resetRequests;
  const seeds = seedKey(migrations);
  const outcome = yield* Effect.gen(function* () {
    yield* ready;
    yield* verify(server, true);
    for (;;) {
      const outcome = yield* apply(
        server,
        wanted,
        resets.now ? "reset" : resets.onChange ? "resetRisky" : "keep",
        // Starting can take minutes, and an old version must not delete rows.
        () => take(migrations, source).key === files.key,
        readSeeds(migrations, wanted.tables),
      );
      if (outcome.is !== "superseded") return outcome;
      files = yield* settled(migrations, source);
      wanted = yield* desired(migrations, source).pipe(using(files));
      for (const note of wanted.notes)
        if (!notes.has(note)) {
          notes.add(note);
          yield* say(note);
        }
    }
  }).pipe(
    connected(server),
    Effect.mapError((error) =>
      error instanceof Unfinished ? Error(error.message + again) : error,
    ),
    Effect.raceFirst(died),
  );
  yield* forget(keys);
  const waiting = outcome.is === "risky" || outcome.is === "damaged";
  const about =
    outcome.is === "risky" ? consequences(outcome, source) : undefined;
  if (waiting && !keys?.open())
    return yield* Effect.fail(
      Error(
        (outcome.is === "risky"
          ? "The saved definitions changed since this database was created, and it needs to be created again:\n  " +
            outcome.reasons.join("\n  ") +
            "\n" +
            (about ? about + " " : "")
          : "The database is incomplete, or does not match its history. ") +
          "Nothing was changed." +
          again,
      ),
    );
  if (waiting) yield* pause(outcome, keys, source);
  else if (outcome.is === "unchanged")
    yield* say("Ready with the data of the last run · " + objects(wanted));
  else yield* report(outcome, wanted);
  let listening = false;
  const usable = Effect.suspend(() => {
    if (listening) return Effect.void;
    listening = true;
    return say("Listening on 127.0.0.1:" + server.port + ". Ctrl+C stops it.");
  });
  if (outcome.is !== "damaged") yield* usable;
  const following = follow({
    server,
    migrations,
    files,
    seeds,
    applied: waiting ? undefined : wanted,
    damaged: outcome.is === "damaged",
    asked: offerKey(outcome, source),
    notes,
    resetRisky: resets.onChange,
    keys,
    usable,
  });

  const [file, ...rest] = command;
  // A signal ends this from outside.
  if (file === undefined) return yield* Effect.raceFirst(following, died);
  const url = new URL(server.url);
  url.pathname = "/" + database;
  const child = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const child = start([file, ...rest], {
        ...environment,
        CLICKBOX_URL: url.href,
      });
      if (child.target) guarding.owns({ child: child.target });
      forward.to = child.signal;
      return child;
    }),
    (child) =>
      Effect.suspend(() => {
        child.signal("SIGTERM");
        return Effect.andThen(child.exited, child.cleaned);
      }),
  );
  return yield* child.exited.pipe(
    Effect.raceFirst(following),
    Effect.raceFirst(died),
  );
});

const handled = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
/** Signals end the startup, or go to the command once it runs. */
const withSignals = Effect.fn("Dev.withSignals")(function* (
  environment: NodeJS.ProcessEnv,
  resets: Resets,
  command: readonly string[],
) {
  const interrupted = yield* Deferred.make<NodeJS.Signals>();
  const forward: { to?: (signal: NodeJS.Signals) => void } = {};
  const listener = (signal: NodeJS.Signals) => {
    if (forward.to) forward.to(signal);
    else Deferred.doneUnsafe(interrupted, Effect.succeed(signal));
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      for (const signal of handled) process.on(signal, listener);
    }),
    () =>
      Effect.sync(() => {
        for (const signal of handled) process.off(signal, listener);
      }),
  );
  return yield* Effect.scoped(
    serve(environment, resets, command, forward),
  ).pipe(
    Effect.raceFirst(
      Deferred.await(interrupted).pipe(
        Effect.map((signal) => 128 + constants.signals[signal]),
      ),
    ),
  );
}, Effect.scoped);

const url = Effect.gen(function* () {
  const { root } = yield* settings();
  const found = yield* running(root);
  if (!found)
    return yield* Effect.fail(
      Error("No development database is running for " + root + "."),
    );
  const usable = yield* verify(found, false).pipe(
    Effect.andThen(complete),
    connected(found),
  );
  if (!usable)
    return yield* Effect.fail(
      Error(
        "The development database is not ready yet. It is still being created, or it needs a reset. The output of clickbox dev says which.",
      ),
    );
  found.url.pathname = "/" + database;
  console.log(found.url.href);
  return 0;
});

const show = Effect.gen(function* () {
  const databases = yield* list;
  if (!databases.length) console.log("No development databases");
  for (const { project, release, volume, container, port } of databases) {
    console.log(
      [
        project,
        "ClickHouse " + release,
        port ? "running on 127.0.0.1:" + port : "stopped",
      ].join("  "),
    );
    if (!existsSync(project))
      console.log(
        "  This directory no longer exists. To delete its data: " +
          (container ? "docker rm -f " + container + " && " : "") +
          "docker volume rm " +
          volume,
      );
  }
  return 0;
});

const discard = Effect.fn("Dev.discard")(function* (yes: boolean) {
  const { root } = yield* settings();
  yield* locked(root);
  const found = yield* belongings(root);
  const { containers, volumes } = found;
  if (!containers.length && !volumes.length) {
    console.log("Nothing to remove for " + root);
    return 0;
  }
  console.log(
    [
      "This deletes the development data of " + root + ":",
      ...containers.map((c) => "  container " + c.name),
      ...volumes.map((v) => "  volume    " + v.name),
    ].join("\n"),
  );
  if (!yes) {
    if (!process.stdin.isTTY) {
      console.log("Nothing was removed. Pass --yes to remove it.");
      return 1;
    }
    const answer = yield* question("Delete it? [y/N] ");
    if (!/^y(es)?$/i.test(answer.trim())) {
      console.log("Nothing was removed.");
      return 1;
    }
  }
  yield* remove(root, found, (what) => console.log("Removed " + what));
  return 0;
}, Effect.scoped);

const main = Effect.fn("Dev.main")(function* (args: readonly string[]) {
  const at = args.indexOf("--");
  const app = at < 0 ? [] : args.slice(at + 1);
  const { values, positionals } = yield* Effect.try({
    try: () =>
      parseArgs({
        args: at < 0 ? [...args] : args.slice(0, at),
        allowPositionals: true,
        options: {
          reset: { type: "boolean" },
          "reset-on-change": { type: "boolean" },
          yes: { type: "boolean" },
          help: { type: "boolean", short: "h" },
        },
      }),
    catch: (error) => Error((error as Error).message + "\n" + usage),
  });
  if (values.help) {
    console.log(usage);
    return 0;
  }
  const [action, ...extra] = positionals;
  if (
    extra.length ||
    (at >= 0 && (action || !app.length)) ||
    ((values.reset || values["reset-on-change"]) && action) ||
    (values.yes && action !== "remove")
  )
    return yield* Effect.fail(Error(usage));
  // The command must not notice our choice of a Docker context.
  const environment = { ...process.env };
  yield* pinContext;
  if (action === undefined)
    return yield* withSignals(
      environment,
      { now: !!values.reset, onChange: !!values["reset-on-change"] },
      app,
    );
  if (action === "url") return yield* url;
  if (action === "list") return yield* show;
  if (action === "remove") return yield* discard(!!values.yes);
  return yield* Effect.fail(Error(usage));
});

const command = (args: readonly string[]) =>
  main(args).pipe(
    Effect.provide(platform),
    Effect.catch((error) =>
      Effect.sync(() => {
        console.error(explain(error));
        return 1;
      }),
    ),
  );

// The usual runner turns every signal into an interrupt and its own exit code.
// Here a signal belongs to the command, and so does the exit code.
const run = makeRunMain(({ fiber, teardown }) => {
  const alive = setInterval(() => {}, 2 ** 31 - 1);
  fiber.addObserver((exit) => {
    clearInterval(alive);
    teardown(exit, (code) => {
      if (code) process.exitCode = code;
    });
  });
});
export const dev = (args: readonly string[]) =>
  run(
    (args[0] === "__guard" ? Effect.as(guard, 0) : command(args)).pipe(
      Effect.map((code) => {
        process.exitCode = code;
      }),
    ),
  );
