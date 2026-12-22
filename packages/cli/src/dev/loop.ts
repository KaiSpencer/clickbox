import { readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseError } from "@clickbox/core";
import * as Effect from "effect/Effect";
import { checkSaved } from "../check.ts";
import type { Server } from "./container.ts";
import {
  apply,
  connected,
  desired,
  same,
  Unfinished,
  verify,
  type Desired,
  type Outcome,
} from "./schema.ts";

// The command after -- owns stdout.
const print = (line: string) => Effect.sync(() => console.error(line));
export const say = (line: string) => print("clickbox: " + line);

export const explain = (error: unknown) =>
  error instanceof DatabaseError
    ? "ClickHouse request failed: " +
      (error.cause instanceof Error ? error.cause.message : error.reason)
    : error instanceof Error
      ? error.message
      : String(error);

/**
 * Changes when a definition is saved, added or removed. Looking is more
 * reliable here than file events, which stop when a directory is replaced, as
 * a Git checkout does, and need every directory to exist first.
 */
export function fingerprint(migrations: string) {
  const files: string[] = [];
  for (const name of ["schema", "external"]) {
    const directory = join(dirname(migrations), name);
    try {
      for (const file of readdirSync(directory, { recursive: true })) {
        if (!String(file).endsWith(".sql")) continue;
        const path = join(directory, String(file));
        const found = statSync(path, { bigint: true, throwIfNoEntry: false });
        if (found)
          files.push([path, found.ino, found.size, found.ctimeNs].join(":"));
      }
    } catch {
      // It does not exist, or somebody is replacing it right now.
      files.push(directory);
    }
  }
  return files.sort().join("\n");
}

/** Lines of the terminal. Only for a session without a command after --. */
export const resetRequests = Effect.acquireRelease(
  Effect.sync(() => {
    let asked = false;
    const lines = createInterface({ input: process.stdin }).on(
      "line",
      (line) => {
        if (line.trim().toLowerCase() === "r") asked = true;
      },
    );
    return {
      take: () => {
        const was = asked;
        asked = false;
        return was;
      },
      close: () => lines.close(),
    };
  }),
  ({ close }) => Effect.sync(close),
);

const interval = "250 millis";

/** Wait for `r`, or for saved files that have stopped changing. */
const next = Effect.fn("Dev.next")(function* (
  migrations: string,
  seen: string,
  reset: () => boolean,
) {
  let previous = seen;
  for (;;) {
    yield* Effect.sleep(interval);
    const current = fingerprint(migrations);
    if (reset()) return { reset: true, seen: current };
    if (current !== seen && current === previous)
      return { reset: false, seen: current };
    previous = current;
  }
});

export const objects = ({ statements: { length } }: Desired) =>
  length + (length === 1 ? " object" : " objects");
const list = (lines: readonly string[]) =>
  Effect.forEach(lines, (line) => print("  " + line), { discard: true });
const firstLine = (sql: string) => {
  const [first, ...rest] = sql.trim().split("\n");
  return first + (rest.length ? " …" : "");
};

/** Say what happened to a database that is complete. */
export const report = Effect.fn("Dev.report")(function* (
  outcome: Exclude<Outcome, { is: "damaged" | "risky" }>,
  wanted: Desired,
) {
  if ("reasons" in outcome) {
    yield* list(outcome.reasons);
    return yield* say(
      (outcome.is === "reset" ? "Deleted all local rows · " : "") +
        "Created " +
        objects(wanted),
    );
  }
  if (outcome.is === "unchanged" || !outcome.statements.length)
    return yield* say(
      "The database matches the saved definitions · " + objects(wanted),
    );
  const { length } = outcome.statements;
  yield* say(
    "Applied " + length + (length === 1 ? " change" : " changes") + ":",
  );
  yield* list(outcome.statements.map(firstLine));
  yield* list(outcome.notes);
});

const remedy = (keys: boolean) =>
  keys
    ? "Type r and press Enter to delete all local rows and create the database again."
    : "To delete all local rows and create the database again, stop this and run clickbox dev --reset.";

/** Say why a database stays as it is, and what the user can do. */
export const pause = Effect.fn("Dev.pause")(function* (
  outcome: Extract<Outcome, { is: "damaged" | "risky" }>,
  keys: boolean,
) {
  if (outcome.is === "risky") {
    yield* say("This change needs the database to be created again:");
    yield* list(outcome.reasons);
  } else
    yield* say("The database is incomplete, or does not match its history.");
  yield* say("Nothing was changed. " + remedy(keys));
});

const checkQueries = Effect.fn("Dev.checkQueries")(function* (
  notes: Set<string>,
) {
  const result = yield* Effect.result(checkSaved());
  if (result._tag === "Failure") {
    // The configuration does not change with a save, so say this once.
    const note = "Queries are not checked. " + explain(result.failure);
    if (notes.has(note)) return;
    notes.add(note);
    return yield* say(note);
  }
  const found = result.success;
  if (!found) return;
  if (found.errors) return yield* print(found.text());
  yield* say(
    "Checked " +
      found.checked +
      (found.checked === 1 ? " query" : " queries") +
      " against schema/ · no errors",
  );
});

/** Apply every save until the session ends. A bad save never ends it. */
export const follow = Effect.fn("Dev.follow")(function* (session: {
  readonly server: Server;
  readonly migrations: string;
  /** The files as they were before `applied` was read. */
  readonly seen: string;
  /** The definitions in the database, unless it is waiting for a reset. */
  readonly applied: Desired | undefined;
  readonly damaged: boolean;
  /** Notes that the user has already seen. */
  readonly notes: Set<string>;
  readonly resetRisky: boolean;
  readonly keys: { readonly take: () => boolean } | undefined;
  /** Runs whenever the database is complete. */
  readonly usable: Effect.Effect<void>;
}) {
  const { server, migrations, notes, keys } = session;
  let { seen, applied, damaged } = session;
  let hinted = false;
  const save = Effect.fn("Dev.save")(function* (reset: boolean) {
    if (damaged && !reset)
      return yield* say(
        "Not applied, because the database is incomplete. " + remedy(!!keys),
      );
    const before = applied;
    // Until this save succeeds, even an undone edit deserves an answer.
    applied = undefined;
    const wanted = yield* desired(migrations);
    for (const note of wanted.notes)
      if (!notes.has(note)) {
        notes.add(note);
        yield* say(note);
      }
    if (!reset && before && same(before.statements, wanted.statements)) {
      applied = before;
      // An engine that only differs elsewhere can still break a query.
      return yield* checkQueries(notes);
    }
    const outcome = yield* verify(server, false).pipe(
      Effect.andThen(
        apply(
          server,
          wanted,
          reset ? "reset" : session.resetRisky ? "resetRisky" : "keep",
        ),
      ),
      connected(server),
    );
    damaged = outcome.is === "damaged";
    if (damaged) keys?.take();
    if (outcome.is === "damaged" || outcome.is === "risky")
      yield* pause(outcome, !!keys);
    else {
      applied = wanted;
      yield* report(outcome, wanted);
      yield* session.usable;
      if (!hinted && outcome.is !== "unchanged") {
        hinted = true;
        yield* say(
          "This writes no migration. When the definitions are ready, run clickbox migrate generate <name>.",
        );
      }
    }
    yield* checkQueries(notes);
  });
  for (;;) {
    const event = yield* next(migrations, seen, () => keys?.take() ?? false);
    seen = event.seen;
    yield* save(event.reset).pipe(
      Effect.catch((error) => {
        if (!(error instanceof Unfinished))
          return say(
            explain(error).replace(/[.\s]*$/, ". Nothing was changed."),
          );
        damaged = true;
        // Nobody could know about the failure when they asked for this.
        keys?.take();
        return say(error.message + " " + remedy(!!keys));
      }),
    );
  }
});
