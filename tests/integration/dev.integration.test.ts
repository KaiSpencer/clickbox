import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Fiber, FileSystem, Schedule } from "effect";
import { join } from "node:path";
import { settled, take, using } from "../../packages/cli/src/dev/files.ts";
import { follow } from "../../packages/cli/src/dev/loop.ts";
import {
  apply,
  connected,
  desired,
} from "../../packages/cli/src/dev/schema.ts";
import { devServer, files } from "./dev-server.ts";

const table = (columns: string) =>
  `CREATE TABLE events (${columns}) ENGINE = MergeTree ORDER BY id;\n`;

/** A session in a temporary project whose database has `events (id)`. */
const session = Effect.fn(function* (
  onAlter: (drop: () => void, answer: () => void) => void,
) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped();
  const migrations = join(root, "migrations");
  yield* fs.makeDirectory(join(root, "schema"));
  const save = (text: string) =>
    fs.writeFileString(join(root, "schema/events.sql"), text);
  yield* save(table("id UInt64"));
  const applied = [{ path: "events.sql", sql: table("id UInt64") }];
  const { server, writes, replace, reads } = yield* devServer(
    root,
    applied,
    onAlter,
  );

  const said: string[] = [];
  const { error } = console;
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      console.error = (line: string) => void said.push(line);
    }),
    () => Effect.sync(() => void (console.error = error)),
  );
  const until = (what: string, check: () => boolean) =>
    Effect.suspend(() =>
      check()
        ? Effect.void
        : Effect.fail(Error("Expected " + what + " in\n" + said.join("\n"))),
    ).pipe(
      Effect.retry({ times: 100, schedule: Schedule.spaced("50 millis") }),
    );
  const keys = { reset: false };
  const fiber = yield* follow({
    server,
    migrations,
    files: take(migrations),
    applied: { statements: applied, notes: [] },
    damaged: false,
    notes: new Set(),
    // Even this must not delete rows after a failure.
    resetRisky: true,
    keys: {
      take: () => {
        const was = keys.reset;
        keys.reset = false;
        return was;
      },
      open: () => true,
    },
    usable: Effect.void,
  }).pipe(Effect.forkScoped);
  return {
    root,
    save,
    writes,
    replace,
    reads,
    said,
    keys,
    fiber,
    until,
    /** Wait for a line, and forget it and everything before it. */
    heard: (text: string) => {
      const at = () => said.findIndex((line) => line.includes(text));
      return until(text, () => at() >= 0).pipe(
        Effect.andThen(Effect.sync(() => void said.splice(0, at() + 1))),
      );
    },
  };
});
const changing = ["INSERT INTO", "ALTER TABLE"];

it.live(
  "after a change without an answer nothing is written until a reset",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { root, save, writes, keys, heard } = yield* session((drop) => {
        // Typed while the change still runs, so before anyone knows.
        keys.reset = true;
        drop();
      });
      // Checking queries needs no database, so a failure does not stop it.
      yield* fs.makeDirectory(join(root, "queries"));
      yield* fs.writeFileString(
        join(root, "queries/names.sql"),
        "SELECT missing FROM events\n",
      );
      const cwd = process.cwd();
      yield* Effect.acquireRelease(
        Effect.sync(() => process.chdir(root)),
        () => Effect.sync(() => process.chdir(cwd)),
      );
      yield* save(table("id UInt64, a String"));
      yield* heard("may have run this statement");
      yield* heard("queries/names.sql");
      yield* Effect.sleep("600 millis");
      expect(writes).toEqual(changing);
      yield* save(table("id UInt64, a String, b String"));
      yield* heard("Not applied, because the database is incomplete.");
      yield* heard("queries/names.sql");
      expect(writes).toEqual(changing);

      keys.reset = true;
      yield* heard("Deleted all local rows");
      expect(writes.slice(2)).toEqual([
        "CREATE TABLE",
        "INSERT INTO",
        "DROP DATABASE",
        "CREATE DATABASE",
        "CREATE TABLE",
        "INSERT INTO",
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "the end of a session lets a change finish, but not for ever",
  () =>
    Effect.gen(function* () {
      const slow = yield* session((_, answer) => setTimeout(answer, 500));
      yield* slow.save(table("id UInt64, a String, b String"));
      yield* slow.until("a change", () => slow.writes.length === 2);
      yield* Fiber.interrupt(slow.fiber);
      expect(slow.writes).toEqual([...changing, "ALTER TABLE", "INSERT INTO"]);
      expect(slow.said.join("\n")).not.toContain("Stopped before");

      const stuck = yield* session(() => {});
      yield* stuck.save(table("id UInt64, a String, b String"));
      yield* stuck.until("a change", () => stuck.writes.length === 2);
      const start = Date.now();
      yield* Fiber.interrupt(stuck.fiber);
      expect(Date.now() - start).toBeLessThan(6000);
      // The history still says that the change did not finish.
      expect(stuck.writes).toEqual(changing);
      expect(stuck.said.join("\n")).toContain("Stopped before");
    }).pipe(Effect.provide(NodeServices.layer)),
  30_000,
);

it.live(
  "checks queries even if the server runs the same statements",
  () =>
    Effect.gen(function* () {
      const { root, save, writes, heard } = yield* session(() => {});
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(join(root, "queries"));
      yield* fs.writeFileString(
        join(root, "queries/names.sql"),
        "SELECT missing FROM events\n",
      );
      const cwd = process.cwd();
      yield* Effect.acquireRelease(
        Effect.sync(() => process.chdir(root)),
        () => Effect.sync(() => process.chdir(cwd)),
      );
      yield* save(
        table("id UInt64").replace(
          "MergeTree",
          "ReplicatedMergeTree('/t/{shard}', '{replica}')",
        ),
      );
      yield* heard("queries/names.sql");
      expect(writes).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "removing a file that cannot be read applies the rest",
  () =>
    Effect.gen(function* () {
      const { root, save, heard } = yield* session((_, answer) => answer());
      const fs = yield* FileSystem.FileSystem;
      const broken = join(root, "schema/extra.sql");
      yield* fs.symlink(join(root, "missing.sql"), broken);
      yield* save(table("id UInt64, a String"));
      yield* heard("Nothing was changed.");
      yield* fs.remove(broken);
      yield* heard("ALTER TABLE events ADD COLUMN a String;");
    }).pipe(Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "writes nothing more once another server has the port",
  () =>
    Effect.gen(function* () {
      const taken = yield* session((_, answer) => {
        taken.replace();
        answer();
      });
      yield* taken.save(table("id UInt64, a String, b String"));
      yield* taken.heard("the server did not identify itself");
      expect(taken.writes).toEqual(changing);
    }).pipe(Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "a file that comes and goes withdraws the offer of a reset",
  () =>
    Effect.gen(function* () {
      const { root, writes, keys, heard } = yield* session(() => {});
      const fs = yield* FileSystem.FileSystem;
      keys.reset = true;
      yield* heard("To confirm, type r");
      const other = join(root, "schema/other.sql");
      yield* fs.writeFileString(other, "SELECT 1;\n");
      yield* Effect.sleep("300 millis");
      yield* fs.remove(other);
      yield* Effect.sleep("300 millis");
      keys.reset = true;
      yield* heard("To confirm, type r");
      expect(writes).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "checks queries against the schema of this session",
  () =>
    Effect.gen(function* () {
      const { root, save, heard } = yield* session((_, answer) => answer());
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(join(root, "queries"));
      yield* fs.writeFileString(
        join(root, "queries/names.sql"),
        "SELECT name FROM events\n",
      );
      // The configuration now names another schema, which has the column.
      yield* fs.makeDirectory(join(root, "other/schema"), { recursive: true });
      yield* fs.writeFileString(
        join(root, "other/schema/events.sql"),
        table("id UInt64, name String"),
      );
      yield* fs.writeFileString(
        join(root, "clickbox.config.ts"),
        'export default { migrations: "other/migrations" };\n',
      );
      const cwd = process.cwd();
      yield* Effect.acquireRelease(
        Effect.sync(() => process.chdir(root)),
        () => Effect.sync(() => process.chdir(cwd)),
      );
      yield* save(table("id UInt64, a String"));
      yield* heard("queries/names.sql");
    }).pipe(Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "an edit undone at any moment before the drop keeps every row",
  () =>
    Effect.gen(function* () {
      const [old, risky] = [
        table("id UInt64, a String"),
        table("id UInt64"),
      ].map((sql) => [{ path: "events.sql", sql }]);
      for (const mode of ["reset", "resetRisky"] as const) {
        let kept = 0;
        // Undo it during each request in turn, until one is after the drop.
        for (let at = 1; ; at++) {
          const { server, writes, history, reads } = yield* devServer(
            "/project",
            old!,
            (_, answer) => answer(),
          );
          let current = true;
          let dropped = false;
          reads.on = (count) => {
            if (count !== at) return;
            current = false;
            dropped = writes.includes("DROP DATABASE");
          };
          const outcome = yield* apply(
            server,
            { statements: risky!, notes: [] },
            mode,
            () => current,
          ).pipe(connected(server));
          if (dropped) break;
          kept++;
          expect(outcome.is).toBe("superseded");
          expect(writes).not.toContain("DROP DATABASE");
          expect(history.at(-1)).toMatchObject({
            phase: "applied",
            statements: JSON.stringify(old),
          });
        }
        expect(kept).toBeGreaterThan(8);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30_000,
);

it.live(
  "a dropped round is read again, even if the files change back",
  () =>
    Effect.gen(function* () {
      const { root, save, reads, heard } = yield* session((_, answer) =>
        answer(),
      );
      const other = join(root, "schema/other.sql");
      yield* save(table("id UInt64, a String"));
      // There at the last look before the write, and gone before the next one.
      reads.on = (count) => {
        if (count !== 9) return;
        files.write(other, "SELECT 1;\n");
        setTimeout(() => files.remove(other), 100);
      };
      yield* heard("ALTER TABLE events ADD COLUMN a String;");
      // Nine for the round that was dropped, and more than that for this one.
      expect(reads.count).toBeGreaterThan(18);
    }).pipe(Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "queries are checked against the round that was applied",
  () =>
    Effect.gen(function* () {
      let next = () => {};
      const { root, save, said, heard } = yield* session((_, answer) => {
        next();
        answer();
      });
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(join(root, "queries"));
      yield* fs.writeFileString(
        join(root, "queries/b.sql"),
        "SELECT b FROM events\n",
      );
      const cwd = process.cwd();
      yield* Effect.acquireRelease(
        Effect.sync(() => process.chdir(root)),
        () => Effect.sync(() => process.chdir(cwd)),
      );
      next = () => {
        files.write(
          join(root, "schema/events.sql"),
          table("id UInt64, a String, b String"),
        );
        next = () => {};
      };
      yield* save(table("id UInt64, a String"));
      yield* heard("ADD COLUMN a String");
      yield* heard("queries/b.sql");
      yield* heard("ADD COLUMN b String");
      yield* heard("Checked 1 query against schema/ · no errors");
      expect(said.join("\n")).not.toContain("queries/b.sql");
    }).pipe(Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "a round reads one version of all files",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const migrations = join(root, "migrations");
      const totals =
        "CREATE TABLE totals (n UInt64) ENGINE = MergeTree ORDER BY n;\n";
      const nested = join(root, "schema/generated");
      yield* fs.makeDirectory(nested, { recursive: true });
      yield* fs.writeFileString(
        join(root, "schema/events.sql"),
        table("id UInt64"),
      );
      yield* fs.writeFileString(join(nested, "totals.sql"), totals);
      const copy = yield* settled(migrations);

      // A generator moves its directory away and writes other files.
      yield* fs.rename(nested, join(root, "aside"));
      yield* fs.makeDirectory(join(root, "external"));
      yield* fs.writeFileString(
        join(root, "external/users.sql"),
        table("id UInt64").replace("events", "users"),
      );
      const { statements } = yield* desired(migrations).pipe(using(copy));
      expect(statements.map((s) => s.sql.trim())).toEqual([
        table("id UInt64").trim(),
        totals.trim(),
      ]);
      expect(take(migrations).key).not.toBe(copy.key);
      yield* fs.remove(join(root, "external"), { recursive: true });
      yield* fs.rename(join(root, "aside"), nested);
      expect(take(migrations).key).toBe(copy.key);
    }).pipe(Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "a reset writes nothing at all to another server",
  () =>
    Effect.gen(function* () {
      const statements = [{ path: "events.sql", sql: table("id UInt64") }];
      const { server, writes, replace } = yield* devServer(
        "/project",
        statements,
        () => {},
      );
      replace();
      const failure = yield* apply(
        server,
        { statements, notes: [] },
        "reset",
        () => true,
      ).pipe(connected(server), Effect.flip);
      expect(String(failure)).toContain("Nothing was changed");
      expect(writes).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  20_000,
);
