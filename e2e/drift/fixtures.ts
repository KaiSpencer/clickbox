import { join } from "node:path";
import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { clickbox } from "../fixtures.ts";
import { database, emptyProject } from "../server.ts";

// Every case starts from this applied history: a table, a destination and an
// incremental view between them. Two rows give restore something to keep.
const baseline = [
  "CREATE TABLE events (id UInt32, name String DEFAULT 'none', n UInt32, ts DateTime) ENGINE=MergeTree ORDER BY id",
  "CREATE TABLE totals (id UInt32, c UInt64) ENGINE=MergeTree ORDER BY id",
  "CREATE MATERIALIZED VIEW counts TO totals AS SELECT id, count() AS c FROM events GROUP BY id",
].join(";\n");
const seed =
  "INSERT INTO events (id, name, n, ts) VALUES (1, 'a', 10, '2026-01-01 00:00:00'), (2, 'b', 20, '2026-01-01 00:00:00')";
export const marker =
  "CREATE TABLE marker (id UInt32) ENGINE=MergeTree ORDER BY id";

type Output = { readonly [key: string]: any };

// A drifted project, driven through CLI commands. `run` keeps the exit code and
// the JSON body of failed commands, which the shared exec fixture discards.
export const drifted = Effect.fn("Drift.project")(function* (
  drift: readonly string[],
) {
  const project = yield* emptyProject;
  yield* project.addMigration("initial", baseline);
  yield* project.exec(["migrate", "apply"]);
  yield* project.command(seed);
  for (const sql of drift) yield* project.command(sql);
  const run = (args: readonly string[]) =>
    clickbox(
      [...args, project.migrations, "--json"],
      project.url,
      project.cwd,
    ).pipe(
      Effect.map(({ exitCode, stdout }) => ({
        code: exitCode,
        out: JSON.parse(stdout) as Output,
      })),
    );
  const ok = (args: readonly string[]) =>
    run(args).pipe(
      Effect.tap(({ code, out }) =>
        Effect.sync(() => expect(code, JSON.stringify(out)).toBe(0)),
      ),
      Effect.map(({ out }) => out),
    );
  const refused = (args: readonly string[]) =>
    run(args).pipe(
      Effect.tap(({ code, out }) =>
        Effect.sync(() => expect(code, JSON.stringify(out)).toBe(1)),
      ),
      Effect.map(({ out }) => out),
    );
  const exists = (table: string) =>
    project
      .rows("EXISTS TABLE " + table)
      .pipe(Effect.map((rows) => (rows[0] as { result: number }).result));
  // Apply one harmless pending migration. Returns its directory so a blocked
  // attempt can be set aside before reconciliation, which refuses pending work.
  const pending = Effect.fn("Drift.pending")(function* () {
    const name = yield* project.addMigration("pending", marker);
    return { name, result: yield* run(["migrate", "apply"]) };
  });
  const setAside = (name: string) =>
    project.fs.remove(join(project.migrations, name), { recursive: true });
  const clean = Effect.fn("Drift.clean")(function* () {
    expect(yield* run(["schema", "diff"])).toEqual({
      code: 0,
      out: { changes: [] },
    });
    const { name, result } = yield* pending();
    expect(result).toEqual({
      code: 0,
      out: { applied: [name + "/migration.sql"] },
    });
    expect(yield* exists("marker")).toBe(1);
  });
  return { ...project, run, ok, refused, exists, pending, setAside, clean };
});

export type Project = Effect.Success<ReturnType<typeof drifted>>;
// Either the command reconciles (with these extra flags) or it refuses.
export type Outcome =
  | { readonly args: readonly string[]; readonly risks?: RegExp }
  | {
      readonly refused: RegExp;
      readonly code?: string;
      readonly args?: readonly string[];
    };
export const fragment = (value: string | RegExp | null | undefined) =>
  value === null
    ? undefined
    : value instanceof RegExp
      ? expect.stringMatching(value)
      : value === undefined
        ? expect.anything()
        : expect.stringContaining(value);

// Preview, then confirm with the same flags, as an operator would.
export const reconcile = Effect.fn("Drift.reconcile")(function* (
  project: Project,
  action: "accept" | "restore",
  args: readonly string[],
  risks?: RegExp,
) {
  const preview = yield* project.ok(["schema", action, ...args]);
  expect(preview.sql.length).toBeGreaterThan(0);
  expect(preview.confirmation).toMatch(/^[0-9a-f]{20}$/);
  if (risks) expect(preview.risks.join("\n")).toMatch(risks);
  const done = yield* project.ok([
    "schema",
    action,
    ...args,
    "--confirm",
    preview.confirmation,
  ]);
  expect(done.sql).toEqual(preview.sql);
  expect(done.confirmation).toBeNull();
  return done;
});

export const refusal = Effect.fn("Drift.refusal")(function* (
  project: Project,
  action: "accept" | "restore",
  outcome: Extract<Outcome, { refused: RegExp }>,
) {
  const out = yield* project.refused([
    "schema",
    action,
    ...(outcome.args ?? []),
  ]);
  expect(out.error).toMatch(outcome.refused);
  if (outcome.code) expect(out.code).toBe(outcome.code);
  // A refusal changes nothing: the drift is still reported.
  expect((yield* project.run(["schema", "diff"])).code).toBe(1);
});
// A second database stands in for anything else on the server.
export const neighbour = Effect.gen(function* () {
  const other = yield* database;
  const name = new URL(other.url).pathname.slice(1);
  const command = (query: string) =>
    Effect.tryPromise(() => other.client.command({ query }));
  return { name, command };
});
