import { refuseReplicatedSteps } from "./replicated.ts";
import { join } from "node:path";
import { Database } from "@clickbox/core";
import { editorTokens } from "@clickbox/core/lexer";
import { parseExact, unmarked } from "@clickbox/core/exact";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { safely } from "./backfill.ts";
import { InvalidMigration } from "./changes.ts";
import { isView } from "./catalog.ts";
import { readSettings } from "./definition.ts";
import { preflight } from "./deploy.ts";
import { commentOf, declarations, keyColumns, names } from "./facts.ts";
import { withKept } from "./generate.ts";
import { byHand, hiddenReason, hidesValue } from "./hidden.ts";
import {
  ExactJournals,
  jobJournal,
  MigrationJournal,
  recordsTables,
} from "./journal.ts";
import {
  clausesOf,
  rebuildsIn,
  singleSteps,
  widening,
  type Rebuild,
} from "./model.ts";
import { plan } from "./plan.ts";
import {
  checkSource,
  checkZone,
  describeSize,
  inspect,
  otherJobs,
  checkLimits,
  rehearseCopy,
  uncheckedType,
  unsettledRows,
} from "./rebuild.ts";
import { declared } from "./rehearsal.ts";
import { changedClauses } from "./rejection.ts";
import { checkReplicas } from "./replicas.ts";
import {
  checkOwnership,
  definitions,
  desiredDirectory,
  differences,
  fault,
  hash,
  openReplay,
  type Snapshot,
} from "./schema.ts";
import {
  createMigration,
  externalSteps,
  load,
  projectId,
  readSteps,
  type MigrationSteps,
} from "./source.ts";
import { isReplicated } from "./replicated.ts";
import { validateDeployment } from "./validate.ts";
import { creates, storedView } from "./objects.ts";

type Table = Snapshot[number];
const identifier = /^[a-z_]\w*$/i;

// What a rebuild is for, and everything else that differs. Both definitions come
// from the same server, so whatever is not named here is equal.
const compare = Effect.fn("Rebuild.compare")(function* (
  from: Table,
  to: Table,
) {
  const [was, is] = yield* Effect.all([
    declared(from.sql),
    declared(to.sql),
  ]).pipe(
    Effect.mapError(() => fault(from.name, "Cannot read this definition.")),
  );
  const [before, after] = yield* Effect.all([
    parseExact(from.sql),
    parseExact(to.sql),
  ]).pipe(
    Effect.mapError(() => fault(from.name, "Cannot read this definition.")),
  );
  const types = new Map(to.columns);
  const widened: string[] = [];
  const others: string[] = [];
  for (const name of new Set([...was.keys(), ...is.keys()])) {
    const [a, b] = [was, is].map((all) => all.get(name)?.map((t) => t.text));
    if (a?.join(" ") === b?.join(" ")) continue;
    // The name as in the tree. The one above is written as SQL.
    const [column, type] =
      from.columns.find(([c]) => "column " + unmarked(c) === name) ?? [];
    const next = column === undefined ? undefined : types.get(column);
    if (
      a &&
      b &&
      column !== undefined &&
      type !== undefined &&
      next !== undefined &&
      widening(type, next) &&
      // Nothing but the type, which is one word.
      a[1] === type &&
      b[1] === next &&
      a.toSpliced(1, 1).join(" ") === b.toSpliced(1, 1).join(" ")
    )
      widened.push(column);
    else others.push(name);
  }
  if (
    !others.length &&
    [...was.keys()].some((name, i) => name !== [...is.keys()][i])
  )
    others.push("the order of the columns");
  const [hadTokens, wantsTokens] = yield* Effect.all([
    editorTokens(from.sql),
    editorTokens(to.sql),
  ]);
  if (
    clausesOf(from.sql, hadTokens).ttl?.sql !==
    clausesOf(to.sql, wantsTokens).ttl?.sql
  )
    others.push("TTL");
  if (commentOf(before) !== commentOf(after)) others.push("the table comment");
  const [had, wants] = yield* Effect.all([
    readSettings(from.sql),
    readSettings(to.sql),
  ]);
  const settings = [...new Set([...had.keys(), ...wants.keys()])].filter(
    (name) => had.get(name)?.value !== wants.get(name)?.value,
  );
  const storage =
    typeof before === "object" && "storage" in before
      ? before.storage
      : undefined;
  const keys = keyColumns(storage);
  return {
    // Only a new table can have these. The keys come from the parsed clauses.
    fixed: changedClauses(before, after).fixed,
    settings,
    widened,
    keyWidened: widened.filter((c) => [...keys].some((key) => names(key, c))),
    others,
  };
});

// Names that a backfill or another statement can still know. The new tables of
// earlier rebuilds are the exception. See `readSteps`.
const usedNames = (steps: MigrationSteps) => {
  const fresh = new Set(rebuildsIn(steps).map((r) => r.create.path));
  return singleSteps(steps).flatMap((step) =>
    step.kind === "renameTable"
      ? [step.to]
      : creates(step) && !fresh.has(step.path)
        ? [step.target]
        : [],
  );
};
const unusedName = (used: ReadonlySet<string>, names: Iterable<string>) => {
  for (const name of names) if (!used.has(name)) return name;
  // The names below never end.
  throw new Error("Unreachable");
};
function* stamped(prefix: string) {
  const now = new Date();
  for (;;) {
    yield prefix + now.toISOString().replace(/\D/g, "").slice(0, 14);
    now.setUTCSeconds(now.getUTCSeconds() + 1);
  }
}

const column = (name: string) => "`" + name + "`";
const plainName = (name: string) =>
  identifier.test(name) && !/^(FROM|SELECT|SETTINGS)$/i.test(name)
    ? name
    : column(name);

// A rebuild counts as one only if all its statements are in one migration.
const parseRebuild = Effect.fn("Rebuild.parse")(function* (
  migration: string,
  contents: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const temp = yield* fs.makeTempDirectoryScoped();
  yield* fs.makeDirectory(join(temp, migration));
  const file = migration + "/migration.sql";
  yield* fs.writeFileString(join(temp, file), contents);
  return yield* readSteps(temp, [[file]]);
}, Effect.scoped);

// Everything that the migration is made from.
const fingerprint = (...sources: MigrationSteps[]) =>
  hash(sources.map((s) => s.map((x) => [x.path, x.digest, x.sql])));

/** Writes the migration that gives a table the layout that schema/ defines. */
export const createRebuild = Effect.fn("Rebuild.create")(function* (
  root: string,
  table: string,
  options: { preview?: boolean | undefined } = {},
) {
  if (!identifier.test(table))
    return yield* fault(table, "Unsupported identifier.");
  if (plainName(table) !== table)
    return yield* fault(
      table,
      "This name is a keyword of ClickHouse, and a rebuild cannot swap such a table. Rename it in a migration first.",
    );
  const history = yield* load(root);
  const id = yield* projectId(root);
  if (!id)
    return yield* fault(
      table,
      "A rebuild needs a project ID. Run clickbox migrate init first.",
    );
  const migration = "rebuild_" + table.toLowerCase();
  const named = <A, R, E>(effect: Effect.Effect<A, E, R>) =>
    Effect.mapError(effect, (error) =>
      // The migration does not exist yet, so its path would help nobody.
      error instanceof InvalidMigration &&
      error.path.startsWith(migration + "/")
        ? (fault(
            table,
            error.reason.replace(/^Unsupported deployment SQL\. /, ""),
          ) as E)
        : error,
    );
  const built = yield* Effect.gen(function* () {
    const replay = yield* openReplay(root);
    const saved = yield* definitions(yield* desiredDirectory(root));
    const current = yield* replay.at(history);
    const desired = yield* withKept(saved, history, current);
    const wanted = yield* replay.at(desired);
    const from = current.find((t) => t.name === table);
    const to = wanted.find((t) => t.name === table);
    if (!from)
      return yield* fault(
        table,
        "No migration creates this table. Rebuild only a table that Clickbox manages.",
      );
    if (!to) return yield* fault(table, "schema/ does not define this table.");
    if ([from, to].some((t) => isView(t.engine) || t.engine === storedView))
      return yield* fault(
        table,
        "This is a view. Only a table can be rebuilt.",
      );
    // Validation would name a statement that nobody has seen yet.
    const reader = current.find(
      ({ name, engine }) =>
        engine === "Dictionary" &&
        history
          .filter((s) => s.kind === "dictionary")
          .findLast((s) => s.target === name)?.source === table,
    );
    if (reader)
      return yield* fault(
        table,
        `Dictionary ${reader.name} reads this table. Drop it in a migration before the rebuild, and create it again in one after the swap. Queries that use it fail in between.`,
      );
    if (from.sql === to.sql)
      return yield* fault(
        table,
        "schema/ and the migrations agree on this table. Change its ORDER BY, PRIMARY KEY or PARTITION BY in schema/ first, then run this command again.",
      );
    if ([from, to].some((t) => t.engine !== "MergeTree"))
      return yield* fault(
        table,
        `A rebuild supports only MergeTree tables for now, and this one ${from.engine === to.engine ? `uses ${from.engine}` : `changes from ${from.engine} to ${to.engine}`}.${[from, to].some((t) => isReplicated(t.engine)) ? " Create a second table with another name and copy the rows into it instead." : ""}`,
      );
    const change = yield* compare(from, to);
    if (change.others.length)
      return yield* fault(
        table,
        `schema/ also changes ${change.others.join(", ")}. A rebuild changes only the keys, the partitions, the table settings and integer types, and keeps the rest. Undo one of the two edits in schema/, create the first migration, then make the other edit and create the second one.`,
      );
    if (!change.fixed && !change.keyWidened.length)
      return yield* fault(
        table,
        "This change needs no rebuild. Run clickbox migrate generate <name>.",
      );
    const kinds = new Map(
      declarations(yield* parseExact(to.sql)).map((c) => [
        String(c.name),
        String(c.default_specifier ?? ""),
      ]),
    );
    const stored = from.columns.filter(
      ([c]) => !/^(ALIAS|EPHEMERAL)$/.test(kinds.get(c) ?? ""),
    );
    const unchecked = uncheckedType(
      stored.map(([name, type]) => ({ name, type })),
    );
    if (unchecked) return yield* fault(table, unchecked);
    // Validation compares names as text, which cannot show every byte.
    const odd = stored.find(([c]) => /[`\\]/.test(unmarked(c)));
    if (odd)
      return yield* fault(
        table + "." + odd[0],
        "Unsupported column identifier.",
      );
    const taken = new Set([
      ...usedNames(history),
      ...[
        ...current,
        ...wanted,
        ...replay.external.map((s) => ({ name: s.target })),
      ].map((t) => t.name),
    ]);
    const fresh = unusedName(
      taken,
      (function* () {
        yield table + "_new";
        yield* stamped(table + "_new_");
      })(),
    );
    const old = unusedName(taken, stamped(table + "_old_"));
    const create = to.sql.replace(
      /^CREATE TABLE (\S+)/,
      () => "CREATE TABLE " + fresh,
    );
    const list = stored.map(([c]) => plainName(c)).join(", ");
    const computed = stored.some(([c]) => kinds.get(c) === "MATERIALIZED");
    const sql = [
      create.replace(/;?\s*$/, ";"),
      `INSERT INTO ${fresh} (${list}) ${computed ? "SETTINGS insert_allow_materialized_columns = 1 " : ""}SELECT ${list} FROM ${table};`,
      `EXCHANGE TABLES ${table} AND ${fresh};`,
      `RENAME TABLE ${fresh} TO ${old};`,
    ];
    const contents = sql.join("\n\n") + "\n";
    if (yield* hidesValue(contents))
      return yield* fault(
        table,
        hiddenReason(
          byHand +
            " A rebuild has four statements: see https://clickbox.dev/docs/rebuilds#1-create-the-migration",
        ),
      );
    const added = yield* named(parseRebuild(migration, contents));
    const steps = [...history, ...added];
    const [rebuild] = rebuildsIn(added);
    if (!rebuild)
      return yield* fault(table, "Cannot write a rebuild for this definition.");
    yield* checkOwnership(replay.external, steps);
    const valid = yield* named(validateDeployment(steps));
    if (valid.unmet) return yield* named(Effect.fail(valid.unmet));
    // Replay the migration, and let nothing but the layout differ.
    const result = yield* named(replay.at(steps, added));
    const expected = [
      ...current.filter((t) => t.name !== table),
      to,
      {
        ...from,
        name: old,
        sql: from.sql.replace(
          /^CREATE TABLE (\S+)/,
          () => "CREATE TABLE " + old,
        ),
      },
    ];
    const [wrong] = differences(expected, result);
    if (wrong)
      return yield* fault(
        wrong.name,
        "Replaying the migration gives another definition than schema/, so it was not written.",
      );
    // The last statement about a view says what it does now.
    const edges = new Map(
      history.flatMap((step) => {
        const edge = valid.get(step.path);
        return edge ? [[step.target, edge] as const] : [];
      }),
    );
    const writers = [...edges].flatMap(([view, edge]) =>
      edge.destination === table && current.some((t) => t.name === view)
        ? [{ view, ...edge }]
        : [],
    );
    const others = differences(wanted, current).filter((d) => d.name !== table);
    return {
      rebuild,
      steps,
      contents,
      sql,
      change,
      writers,
      others,
      // Of what was compared, not of another look at the files.
      compared: fingerprint(history, saved, replay.external),
    };
  }).pipe(Effect.scoped);
  const { rebuild, change, writers, others } = built;
  const notes = [
    ...(change.settings.length
      ? [
          `The new table also has other settings: ${change.settings.join(", ")}.`,
        ]
      : []),
    ...writers.map(({ view, refresh, source }) =>
      refresh
        ? `View ${view} writes to ${table} on a schedule. Run SYSTEM STOP VIEW ${view} when you pause writes, and SYSTEM START VIEW ${view} after the swap.`
        : `View ${view} writes to ${table} when rows arrive in ${source}, so pause writes to ${source} too.`,
    ),
    ...(others.length
      ? [
          `schema/ has other changes that are not in this migration: ${others.map((d) => d.name).join(", ")}. Run clickbox migrate generate for them.`,
        ]
      : []),
  ];
  // Also for another table, because the history is shared.
  yield* refuseReplicatedSteps([...(yield* externalSteps(root)), ...history]);
  return {
    table,
    old: rebuild.old,
    sql: built.sql,
    notes,
    // Checks the target before the file is written.
    check: named(checkTarget(root, id, built.steps, rebuild)),
    write: options.preview
      ? Effect.succeed(null)
      : Effect.gen(function* () {
          // The checks take time, and the migration contains a whole definition.
          // After an edit it could undo what it never compared.
          const now = fingerprint(
            yield* load(root),
            yield* definitions(yield* desiredDirectory(root)),
            yield* externalSteps(root),
          );
          if (now !== built.compared)
            return yield* fault(
              table,
              "The migrations or schema/ changed while this command was running, so nothing was written. Run it again.",
            );
          return yield* createMigration(root, migration, built.contents);
        }),
  };
});

/**
 * What `migrate apply`, `rebuild run` and the swap would refuse on this server,
 * as far as it can be known before the new table exists.
 */
const checkTarget = Effect.fn("Rebuild.checkTarget")(function* (
  root: string,
  id: string,
  steps: MigrationSteps,
  r: Rebuild,
) {
  return yield* Effect.gen(function* () {
    yield* checkReplicas({ project: true, jobs: true });
    const journal = yield* MigrationJournal.pipe(
      Effect.provide(MigrationJournal.clickhouse(id)),
    );
    const events = yield* journal.read;
    const pending = yield* Effect.fromResult(plan(steps, events));
    // A journal that does not exist yet gets the column.
    yield* recordsTables(r.create.path);
    yield* checkZone(r);
    yield* preflight(
      root,
      steps,
      pending,
      yield* validateDeployment(steps),
      id,
      events,
    );
    const source = yield* inspect(r.table);
    if (!source)
      return `This database has no table ${r.table} yet, so clickbox migrate apply creates it with the new layout and copies nothing.`;
    const jobs = yield* otherJobs(root, r, yield* jobJournal(id).read);
    if (jobs?.refuse) return yield* fault(r.table, jobs.reason);
    // Then nothing is copied, and none of the rest matters.
    if (source.empty)
      return `${r.table} is empty here, so clickbox migrate apply makes the whole change at once.`;
    const { content, free } = yield* checkSource(r, source, undefined);
    yield* checkLimits(r);
    const unsettled = unsettledRows(r, content);
    if (unsettled) return yield* fault(r.table, unsettled);
    const { note, later } = yield* rehearseCopy(r, source, content, pending);
    return [
      `${r.table} holds ${describeSize(content)} here. The copy needs about as much free disk space again, and ${describeSize({ bytes: free })} are free.`,
      ...[note, later].filter((said) => said !== undefined),
      ...(jobs ? [jobs.reason] : []),
    ].join(" ");
  }).pipe(
    Effect.provideService(Database, yield* safely(r.table)),
    Effect.provideService(ExactJournals, true),
  );
});
