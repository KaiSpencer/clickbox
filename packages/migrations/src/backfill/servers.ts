import { Database } from "@clickbox/core";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import { fault } from "../changes.ts";
import { keeperGrant, ReplicaWait, type Cluster } from "../cluster.ts";
import { outside, queryReads } from "../facts.ts";
import { backfillTable, JournalName, type jobJournal } from "../journal.ts";
import type { Definition, Planned } from "./planner.ts";

// A job in a project with replicated tables. Any server can answer any of its
// queries, and one that lacks rows copies fewer of them without an error. Its
// check then passes too. So before every batch and every check, all replicas must
// have all rows. The reasons are in docs/contributing/backfill-design.md.

const guide = "See https://clickbox.dev/docs/backfills#replicated-tables";
// Their values differ between the servers. `outside` has the dictionaries, and
// others that depend on the configuration of a server.
const ofServer =
  /^(hostName|FQDN|fullHostName|serverUUID|(server)?timezone|uptime|version|buildId|revision|getSetting(OrDefault)?)$/i;
const named = (value: unknown): string | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const { type, name } = value as Record<string, unknown>;
  if (type === "Function" && ofServer.test(String(name)))
    return "function " + String(name);
  for (const child of Object.values(value)) {
    const found = named(child);
    if (found) return found;
  }
  return undefined;
};

/** Stops a job whose rows can depend on the server that runs it. */
export const refuseServerQueries = Effect.fn("Backfill.refuseServerQueries")(
  function* ({ name, ast, check }: Definition) {
    for (const [file, query] of [
      ["backfill.sql", ast.select],
      ["verify.sql", check],
    ] as const) {
      // This can be a table that no wait would cover, or a column. The server
      // can hide the table from this account, so it cannot tell.
      const [member] = queryReads(query).memberTables;
      if (member !== undefined)
        return yield* fault(
          name,
          `${file} has ${member} after IN, which can be a table or a column. The project has replicated tables, so Clickbox must know every table that a job reads. For a table, write IN (SELECT … FROM ${member}). For an array column, write has(${member}, …). ${guide}`,
        );
      const found = outside(query) ?? named(query);
      if (found)
        return yield* fault(
          name,
          `${file} uses ${found}. The project has replicated tables, so any server can run a batch or its check, and each can give another result for this. Remove it from the query. ${guide}`,
        );
    }
  },
);

export const refuseServerDays = ({ name, spec, followsServer }: Planned) =>
  followsServer
    ? fault(
        name,
        `Days of ${spec.source}.${spec.range.column} begin when the server says so, and any server can run a batch. Give the column a time zone, such as DateTime('UTC'), or name one in toDate. ${guide}`,
      )
    : Effect.void;

type Row = {
  readonly attempt: string;
  readonly phase: "succeeded" | "accepted" | "verified";
};

export const makeServers = Effect.fn("Backfill.servers")(function* (
  { name, spec, ast, check: verify }: Definition,
  digest: string,
  journal: ReturnType<typeof jobJournal>,
  cluster: Cluster,
  // The first migration that is not applied yet. Its views do not exist.
  pending: string | undefined,
  again: boolean,
) {
  const next = again
    ? ` Then run clickbox backfill reverify ${name} --ingestion-paused. It inserts nothing.`
    : ` Then run clickbox backfill resume ${name}. It goes on from there and inserts nothing twice.`;
  // Names a replica that is offline, instead of waiting for it.
  const check = cluster
    .check(name)
    .pipe(
      Effect.mapError((error) =>
        error._tag === "InvalidMigration" && / is offline\. /.test(error.reason)
          ? fault(name, error.reason + next)
          : error,
      ),
    );
  yield* check;
  const db = yield* Database;
  const table = backfillTable(yield* JournalName);
  if (!(yield* db.granted!(keeperGrant)))
    return yield* fault(
      name,
      `Only Keeper shows when every replica has the rows that a batch reads. Run GRANT ${keeperGrant} TO the account that runs backfills. It can then read everything that ClickHouse keeps in Keeper. ${guide}`,
    );
  yield* cluster.checkInserts(name);
  const reads = [ast.select, verify].map(queryReads);
  // A view that lacks rows of its other tables writes too little, for good.
  const { filled, stored } = cluster.throughViews(spec.destination, pending);
  const tables = [
    ...new Set([
      spec.source,
      ...filled,
      ...stored,
      ...reads.flatMap((r) => [...r.tables]),
    ]),
  ];
  // Workers take turns, so that only one of them asks Keeper at a time. Once one
  // gave up, the others would only wait for the same replica again.
  const turn = yield* Semaphore.make(1);
  let stopped: ReturnType<typeof fault> | undefined;
  // The last row of this run that all replicas have confirmed.
  let last: Row | undefined;
  /**
   * Waits until every replica has all rows that the tables had when this row of
   * the history was written, and has finished their mutations.
   */
  const wait = Effect.fn("Backfill.waitForServers")(function* (
    before: string,
    row = last!,
  ) {
    if (stopped) return yield* stopped;
    yield* check;
    const result = yield* cluster.complete(
      tables,
      { ...row, journal: table, changes: true },
      Date.now() + (yield* ReplicaWait),
      before,
    );
    if (result.is === "open")
      return yield* (stopped = fault(name, result.reason + next));
  }, turn.withPermits(1));
  return {
    wait,
    confirmed: (row: Row) => {
      last = row;
    },
    /**
     * The same for everything until now. Only a new row can show that: one from an
     * earlier run says nothing about rows that came into the source since.
     */
    ready: Effect.fn("Backfill.serversReady")(function* (before: string) {
      const attempt = crypto.randomUUID();
      const phase = "accepted";
      // Outside the paths of the job, so it changes nothing about its state.
      yield* journal.append({ path: name + ".ready", digest, attempt, phase });
      last = { attempt, phase };
      yield* wait(before);
    }),
  };
});
export type Servers = Effect.Success<ReturnType<typeof makeServers>>;
