import { DatabaseError } from "@clickbox/core";
import { pinContext } from "@clickbox/core/docker";
import { platform, question } from "@clickbox/core/platform";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { makeRunMain } from "effect/Runtime";
import { existsSync, realpathSync } from "node:fs";
import { constants } from "node:os";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { config } from "../config.ts";
import { project } from "../discovery.ts";
import { start } from "./child.ts";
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
import { guard, startGuard } from "./guard.ts";
import { acquire, lockPath } from "./lock.ts";
import {
  apply,
  complete,
  connected,
  database,
  desired,
  ready,
  verify,
} from "./schema.ts";

const usage = `Usage: clickbox dev [--reset] [-- command]
       clickbox dev url | list
       clickbox dev remove [--yes]

  Starts a local ClickHouse in Docker for this project and creates the objects in
  schema/. The command after -- runs with CLICKBOX_URL set to that database.
  Ctrl+C stops the server and keeps its data.

  --reset  Delete all local rows and create the database again
  url      Print the address of the running database
  list     Show the development databases on this machine
  remove   Delete this project's container and data

This never connects to the database in CLICKBOX_URL.`;

// The command after -- owns stdout.
const say = (line: string) =>
  Effect.sync(() => console.error("clickbox: " + line));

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

const serve = Effect.fn("Dev.serve")(function* (
  environment: NodeJS.ProcessEnv,
  reset: boolean,
  command: readonly string[],
  forward: { to?: (signal: NodeJS.Signals) => void },
) {
  const { migrations, root, dev } = yield* settings();
  yield* locked(root);
  // Check the definitions before anything starts.
  const wanted = yield* desired(migrations);
  for (const note of wanted.notes) yield* say(note);
  const image = serverImage(dev?.version);
  const guarding = yield* startGuard(lockPath(root));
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

  const result = yield* Effect.gen(function* () {
    yield* ready;
    yield* verify(server, true);
    return yield* apply(server, wanted, reset);
  }).pipe(connected(server), Effect.raceFirst(died));
  if (result === "outdated" || result === "damaged")
    return yield* Effect.fail(
      Error(
        (result === "outdated"
          ? "The saved definitions changed since this database was created."
          : "The database is incomplete, or does not match its history.") +
          " Nothing was changed. Run clickbox dev --reset to delete all local rows and create it again.",
      ),
    );
  const { length } = wanted.statements;
  const count = length + (length === 1 ? " object" : " objects");
  yield* say(
    result === "unchanged"
      ? "Ready with the data of the last run · " + count
      : (result === "reset" ? "Deleted all local rows · " : "") +
          "Created " +
          count,
  );
  yield* say("Listening on 127.0.0.1:" + server.port + ". Ctrl+C stops it.");

  const [file, ...rest] = command;
  // A signal ends this from outside.
  if (file === undefined) return yield* died;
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
  return yield* Effect.raceFirst(child.exited, died);
});

const handled = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
/** Signals end the startup, or go to the command once it runs. */
const withSignals = Effect.fn("Dev.withSignals")(function* (
  environment: NodeJS.ProcessEnv,
  reset: boolean,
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
  return yield* Effect.scoped(serve(environment, reset, command, forward)).pipe(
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
      Error("The development database is not ready. Its objects are missing."),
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
    (values.reset && action) ||
    (values.yes && action !== "remove")
  )
    return yield* Effect.fail(Error(usage));
  // The command must not notice our choice of a Docker context.
  const environment = { ...process.env };
  yield* pinContext;
  if (action === undefined)
    return yield* withSignals(environment, !!values.reset, app);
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
        console.error(
          error instanceof DatabaseError
            ? "ClickHouse request failed: " +
                (error.cause instanceof Error
                  ? error.cause.message
                  : error.reason)
            : error instanceof Error
              ? error.message
              : String(error),
        );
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
