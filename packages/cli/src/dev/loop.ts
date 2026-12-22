import { readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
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

/** A file that cannot be read counts too, because its removal can fix a save. */
function version(path: string) {
  try {
    const { ino, size, ctimeNs } = statSync(path, { bigint: true });
    return [ino, size, ctimeNs].join(":");
  } catch {
    return "unreadable";
  }
}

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
        files.push(path + ":" + version(path));
      }
    } catch {
      // It does not exist, or somebody is replacing it right now.
      files.push(directory);
    }
  }
  return files.sort().join("\n");
}

/** Requests from the terminal to delete all local rows. */
export type Keys = {
  /** Whether somebody asked since the last call. */
  readonly take: () => boolean;
  /** False once the input ended, for example after Ctrl+D. */
  readonly open: () => boolean;
};

/** Reads the terminal. Only for a session without a command after --. */
export const resetRequests = Effect.acquireRelease(
  Effect.sync(() => {
    let asked = false;
    let open = true;
    // The terminal sends whole lines. Text without Enter comes from Ctrl+D, so
    // do not keep it for a later Enter.
    const read = (data: string | Buffer) => {
      const lines = String(data).split("\n").slice(0, -1);
      if (lines.some((line) => line.trim().toLowerCase() === "r")) asked = true;
    };
    const end = () => {
      if (!open) return;
      open = false;
      console.error(
        "clickbox: The terminal input ended, so r no longer works here.",
      );
    };
    const input = process.stdin.on("data", read);
    for (const event of ["end", "error"]) input.on(event, end);
    return {
      take: () => {
        const was = asked;
        asked = false;
        return was;
      },
      open: () => open,
      close: () => {
        input.off("data", read);
        for (const event of ["end", "error"]) input.off(event, end);
        input.pause();
      },
    };
  }),
  ({ close }) => Effect.sync(close),
);

/**
 * Drop requests from before a warning, because nobody could know about it. The
 * analysis blocks this process, so first let the keys of that time arrive.
 */
export const forget = (keys: Keys | undefined) =>
  keys
    ? Effect.sleep("20 millis").pipe(
        Effect.andThen(Effect.sync(() => void keys.take())),
      )
    : Effect.void;

const interval = "250 millis";

/**
 * Read the definitions once they have stopped changing. Several files are not
 * read at one moment, so a read during a save can mix two versions. A table
 * that moved between two files would then look deleted.
 */
export const settled = Effect.fn("Dev.settled")(function* (migrations: string) {
  for (;;) {
    const seen = fingerprint(migrations);
    yield* Effect.sleep(interval);
    if (fingerprint(migrations) !== seen) continue;
    const wanted = yield* Effect.result(desired(migrations));
    if (fingerprint(migrations) === seen)
      return { seen, wanted: yield* Effect.fromResult(wanted) };
  }
});

/**
 * Wait for `r`, or for saved files that have stopped changing. A save comes
 * first, because what it needs can change the user's mind.
 */
const next = Effect.fn("Dev.next")(function* (
  migrations: string,
  seen: string,
  reset: () => boolean,
  /** Runs as soon as any file is different, even if it changes back. */
  changed: () => void,
) {
  let previous = seen;
  for (;;) {
    yield* Effect.sleep(interval);
    const current = fingerprint(migrations);
    if (current !== seen) changed();
    if (reset()) {
      if (current === seen) return { reset: true, seen };
      yield* say("The files have changed since, so r was not used.");
    }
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
  outcome: Exclude<Outcome, { is: "damaged" | "risky" | "superseded" }>,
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

const remedy = (keys: Keys | undefined) =>
  keys?.open()
    ? "Type r and press Enter to delete all local rows and create the database again."
    : "To delete all local rows and create the database again, stop this and run clickbox dev --reset.";

/** Say why a database stays as it is, and what the user can do. */
export const pause = Effect.fn("Dev.pause")(function* (
  outcome: Extract<Outcome, { is: "damaged" | "risky" }>,
  keys: Keys | undefined,
) {
  yield* forget(keys);
  if (outcome.is === "risky") {
    yield* say("This change needs the database to be created again:");
    yield* list(outcome.reasons);
  } else
    yield* say("The database is incomplete, or does not match its history.");
  yield* say("Nothing was changed. " + remedy(keys));
});

const checkQueries = Effect.fn("Dev.checkQueries")(function* (
  migrations: string,
  notes: Set<string>,
) {
  const seen = fingerprint(migrations);
  const result = yield* Effect.result(checkSaved(migrations));
  // The next round reads the newer files and checks the queries again.
  if (fingerprint(migrations) !== seen) return;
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
  readonly keys: Keys | undefined;
  /** Runs whenever the database is complete. */
  readonly usable: Effect.Effect<void>;
}) {
  const { server, migrations, notes, keys } = session;
  let { seen, applied, damaged } = session;
  let hinted = false;
  // A reset must answer an offer, and nothing may have changed since. So an `r`
  // from any other moment only leads to a question.
  let offered = applied === undefined;
  let valid = false;
  const offer = Effect.fn("Dev.offer")(function* (reason: string) {
    yield* forget(keys);
    yield* say(reason);
    offered = true;
  });
  const current = () => fingerprint(migrations) === seen;
  // The next round handles the newer files.
  const skip = (reset: boolean) =>
    reset
      ? say("The files have changed since, so r was not used.")
      : Effect.void;
  const save = Effect.fn("Dev.save")(function* (reset: boolean) {
    const before = applied;
    // Until this save succeeds, even an undone edit deserves an answer.
    applied = undefined;
    offered = false;
    valid = false;
    const read = yield* Effect.result(desired(migrations));
    if (!current()) {
      applied = before;
      return yield* skip(reset);
    }
    const wanted = yield* Effect.fromResult(read);
    valid = true;
    for (const note of wanted.notes)
      if (!notes.has(note)) {
        notes.add(note);
        yield* say(note);
      }
    if (damaged && !reset)
      return yield* offer(
        "Not applied, because the database is incomplete. " + remedy(keys),
      );
    if (!reset && before && same(before.statements, wanted.statements)) {
      applied = before;
      return;
    }
    const outcome = yield* verify(server, false).pipe(
      Effect.andThen(
        apply(
          server,
          wanted,
          reset ? "reset" : session.resetRisky ? "resetRisky" : "keep",
          current,
        ),
      ),
      connected(server),
    );
    if (outcome.is === "superseded") {
      applied = before;
      return yield* skip(reset);
    }
    damaged = outcome.is === "damaged";
    if (outcome.is === "damaged" || outcome.is === "risky") {
      yield* pause(outcome, keys);
      offered = true;
      return;
    }
    applied = wanted;
    yield* report(outcome, wanted);
    yield* session.usable;
    if (!hinted && outcome.is !== "unchanged") {
      hinted = true;
      yield* say(
        "This writes no migration. When the definitions are ready, run clickbox migrate generate <name>.",
      );
    }
  });
  for (;;) {
    const event = yield* next(
      migrations,
      seen,
      () => keys?.take() ?? false,
      () => void (offered = false),
    );
    seen = event.seen;
    if (event.reset && !offered) {
      yield* offer(
        "This deletes all local rows and creates the database again. To confirm, type r and press Enter.",
      );
      continue;
    }
    yield* save(event.reset).pipe(
      Effect.catch((error) => {
        if (!(error instanceof Unfinished))
          return say(
            explain(error).replace(/[.\s]*$/, ". Nothing was changed."),
          );
        damaged = true;
        return offer(error.message + " " + remedy(keys));
      }),
    );
    // Whatever happened to the database, the queries depend only on the files.
    if (valid && current()) yield* checkQueries(migrations, notes);
  }
});
