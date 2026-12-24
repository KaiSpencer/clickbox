import { DatabaseError, refusedSetting } from "@clickbox/core";
import * as Effect from "effect/Effect";
import { basename } from "node:path";
import { checkSaved } from "../check.ts";
import type { Server } from "./container.ts";
import { interval, take, using, type Files, type Source } from "./files.ts";
import { readSeeds, seedKey } from "./seeds.ts";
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
      (refusedSetting(error) ??
        (error.cause instanceof Error ? error.cause.message : error.reason))
    : error instanceof Error
      ? error.message
      : String(error);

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

/**
 * Wait for `r`, or for saved files that have stopped changing. A save comes
 * first, because what it needs can change the user's mind.
 */
const next = Effect.fn("Dev.next")(function* (
  migrations: string,
  source: Source,
  /** Nothing if the files must be read again in any case. */
  seen: Files | undefined,
  reset: () => boolean,
  /** Runs as soon as any file is different, even if it changes back. */
  changed: () => void,
  /** The seed files of the last offer, because a reset loads them too. */
  seeds: string,
) {
  let previous = seen;
  let seeding = seeds;
  for (;;) {
    yield* Effect.sleep(interval);
    const files = take(migrations, source);
    const same = files.key === seen?.key;
    const key = seedKey(migrations);
    if (!same || key !== seeds) changed();
    if (reset()) {
      if (same && key === seeds) return { reset: true, files };
      yield* say("The files have changed since, so r was not used.");
    }
    if (!same && files.key === previous?.key) return { reset: false, files };
    previous = files;
    if (same && key !== seeds && key === seeding)
      return { reset: false, seeds: key, files };
    seeding = key;
  }
});

export const objects = ({ statements, objects = statements.length }: Desired) =>
  objects + (objects === 1 ? " object" : " objects");
const list = (lines: readonly string[]) =>
  Effect.forEach(lines, (line) => print("  " + line), { discard: true });
const firstLine = (sql: string) => {
  const [first, ...rest] = sql.trim().split("\n");
  return first + (rest.length ? " …" : "");
};

/** Say what this session has not said yet. */
export const once = Effect.fn("Dev.once")(function* (
  lines: readonly string[] = [],
  said: Set<string>,
) {
  for (const line of lines)
    if (!said.has(line)) {
      said.add(line);
      yield* say(line);
    }
});

/** Say what happened to a database that is complete. */
export const report = Effect.fn("Dev.report")(function* (
  outcome: Exclude<Outcome, { is: "damaged" | "risky" | "superseded" }>,
  wanted: Desired,
) {
  if ("reasons" in outcome) {
    yield* list(outcome.reasons);
    if (outcome.reasons.length && wanted.source === "migrations")
      yield* say(onlyLocal);
    return yield* say(
      (outcome.is === "reset" ? "Deleted all local rows · " : "") +
        "Created " +
        objects(wanted) +
        (outcome.seeded.length ? " · seeded " + outcome.seeded.join(", ") : ""),
    );
  }
  if (outcome.is === "unchanged" || !outcome.statements.length) {
    yield* say(
      "The database matches the saved definitions · " + objects(wanted),
    );
    return yield* list(outcome.is === "unchanged" ? [] : outcome.notes);
  }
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

/** A reset here says nothing about whether a migration is right. */
export const onlyLocal =
  "This is only about your local rows. To see what a migration does to a real database, run clickbox migrate plan.";

/** What a reset costs, and how to do without one. */
export const consequences = (
  { advice }: Extract<Outcome, { is: "risky" }>,
  source: Source | undefined,
) =>
  advice
    ? `A reset creates the database from your ${source === "schema" ? "schema" : "migrations"} and loads seed/ again. Rows that your application wrote are lost. ${advice}`
    : source === "migrations"
      ? onlyLocal
      : undefined;

/** An offer that says nothing new is not made again. */
export const offerKey = (outcome: Outcome, source: Source) =>
  outcome.is === "risky" && source === "migrations"
    ? JSON.stringify(outcome.reasons)
    : undefined;

/** Say why a database stays as it is, and what the user can do. */
export const pause = Effect.fn("Dev.pause")(function* (
  outcome: Extract<Outcome, { is: "damaged" | "risky" }>,
  keys: Keys | undefined,
  source?: Source,
) {
  yield* forget(keys);
  if (outcome.is === "risky") {
    yield* say("This change needs the database to be created again:");
    yield* list(outcome.reasons);
    const about = consequences(outcome, source);
    if (about) yield* say(about);
  } else
    yield* say("The database is incomplete, or does not match its history.");
  yield* say("Nothing was changed. " + remedy(keys));
});

const unchecked = "Queries are not checked. ";
const checkQueries = Effect.fn("Dev.checkQueries")(function* (
  files: Files,
  notes: Set<string>,
) {
  const result = yield* Effect.result(
    checkSaved(
      files.migrations,
      files.source === "schema" ? "desired" : "history",
      using(files),
    ),
  );
  if (result._tag === "Failure") {
    // The configuration does not change with a save, so say this once.
    const note = unchecked + explain(result.failure);
    if (notes.has(note)) return;
    notes.add(note);
    return yield* say(note);
  }
  // It worked, so the same problem is news if it comes back.
  for (const note of notes) if (note.startsWith(unchecked)) notes.delete(note);
  const found = result.success;
  if (!found) return;
  if (found.errors) return yield* print(found.text());
  yield* say(
    "Checked " +
      found.checked +
      (found.checked === 1 ? " query" : " queries") +
      " against " +
      (files.source === "schema" ? "schema" : basename(files.migrations)) +
      "/ · no errors",
  );
});

/** Apply every save until the session ends. A bad save never ends it. */
export const follow = Effect.fn("Dev.follow")(function* (session: {
  readonly server: Server;
  readonly migrations: string;
  /** The files that `applied` was read from. */
  readonly files: Files;
  /** The seed files before anything was loaded from them. */
  readonly seeds: string;
  /** The definitions in the database, unless it is waiting for a reset. */
  readonly applied: Desired | undefined;
  readonly damaged: boolean;
  /** The offer that the user has already seen, from `offerKey`. */
  readonly asked: string | undefined;
  /** Notes that the user has already seen. */
  readonly notes: Set<string>;
  readonly resetRisky: boolean;
  readonly keys: Keys | undefined;
  /** Runs whenever the database is complete. */
  readonly usable: Effect.Effect<void>;
}) {
  const { server, migrations, notes, keys } = session;
  const { source } = session.files;
  let { applied, damaged, seeds } = session;
  let seen: Files | undefined = session.files;
  let hinted = false;
  /** The open offer. */
  let asked = session.asked;
  // A reset must answer an offer, and nothing may have changed since. So an `r`
  // from any other moment only leads to a question.
  let offered = applied === undefined;
  let valid = false;
  const offer = Effect.fn("Dev.offer")(function* (reason: string) {
    yield* forget(keys);
    yield* say(reason);
    offered = true;
  });
  const save = Effect.fn("Dev.save")(function* (files: Files, reset: boolean) {
    const before = applied;
    // Until this save succeeds, even an undone edit deserves an answer.
    applied = undefined;
    // After an error, the offer is worth saying again.
    const last = asked;
    asked = undefined;
    offered = false;
    valid = false;
    const wanted = yield* desired(migrations, source).pipe(using(files));
    valid = true;
    yield* once(wanted.notes, notes);
    if (damaged && !reset)
      return yield* offer(
        "Not applied, because the database is incomplete. " + remedy(keys),
      );
    if (!reset && before && same(before.statements, wanted.statements)) {
      applied = before;
      return;
    }
    const loading = seedKey(migrations);
    const outcome = yield* verify(server, false).pipe(
      Effect.andThen(
        apply(
          server,
          wanted,
          reset ? "reset" : session.resetRisky ? "resetRisky" : "keep",
          () =>
            take(migrations, source).key === files.key &&
            (!reset || seedKey(migrations) === seeds),
          readSeeds(migrations, wanted.tables),
        ),
      ),
      connected(server),
    );
    if (outcome.is === "superseded") {
      applied = before;
      asked = last;
      valid = false;
      // Look again even if the files change back before the next round.
      seen = undefined;
      if (reset) yield* say("The files have changed since, so r was not used.");
      return;
    }
    damaged = outcome.is === "damaged";
    if (outcome.is === "damaged" || outcome.is === "risky") {
      asked = offerKey(outcome, source);
      if (asked && asked === last) yield* forget(keys);
      else yield* pause(outcome, keys, source);
      offered = true;
      return;
    }
    applied = wanted;
    if (outcome.is === "created" || outcome.is === "reset") seeds = loading;
    yield* report(outcome, wanted);
    yield* once(wanted.remarks, notes);
    yield* session.usable;
    if (source === "schema" && !hinted && outcome.is !== "unchanged") {
      hinted = true;
      yield* say(
        "This writes no migration. When the definitions are ready, run clickbox migrate generate <name>.",
      );
    }
  });
  for (;;) {
    const event: { reset: boolean; seeds?: string; files: Files } = yield* next(
      migrations,
      source,
      seen,
      () => keys?.take() ?? false,
      () => void (offered = false),
      seeds,
    );
    seen = event.files;
    if (event.seeds !== undefined) {
      seeds = event.seeds;
      yield* offer(
        "seed/ has changed. Seed files are loaded only when the database is created. " +
          remedy(keys),
      );
      continue;
    }
    if (event.reset && !offered) {
      yield* offer(
        "This deletes all local rows and creates the database again. To confirm, type r and press Enter.",
      );
      continue;
    }
    yield* save(event.files, event.reset).pipe(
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
    if (valid) yield* checkQueries(event.files, notes);
  }
});
