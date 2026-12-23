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
import { readSeeds, seedKey } from "../../packages/cli/src/dev/seeds.ts";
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
  const { server, writes, replace, reads, loads } = yield* devServer(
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
    seeds: seedKey(migrations),
    applied: { statements: applied, notes: [], tables: [] },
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
    loads,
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
  "an edit undone at any moment before the change leaves the database as it was",
  () =>
    Effect.gen(function* () {
      const [one, two] = [table("id UInt64"), table("id UInt64, a String")].map(
        (sql) => [{ path: "events.sql", sql }],
      );
      for (const { mode, from, to, change, phase } of [
        { mode: "reset", from: two, to: one, change: "DROP DATABASE" },
        { mode: "resetRisky", from: two, to: one, change: "DROP DATABASE" },
        { mode: "keep", from: one, to: two, change: "ALTER TABLE" },
        // Here the database was incomplete before, and stays so.
        {
          mode: "reset",
          from: two,
          to: one,
          change: "DROP DATABASE",
          phase: "creating",
        },
      ] as const) {
        let kept = 0;
        // Undo it during each request in turn, until one is after the change.
        for (let at = 1; ; at++) {
          const { server, writes, history, reads } = yield* devServer(
            "/project",
            from!,
            (_, answer) => answer(),
          );
          if (phase) history[0]!.phase = phase;
          let current = true;
          let changed = false;
          reads.on = (count) => {
            if (count !== at) return;
            current = false;
            changed = writes.includes(change);
          };
          const outcome = yield* apply(
            server,
            { statements: to!, notes: [], tables: [] },
            mode,
            () => current,
          ).pipe(connected(server));
          if (changed) break;
          kept++;
          expect(outcome.is).toBe("superseded");
          expect(writes).not.toContain(change);
          expect(history.at(-1)).toMatchObject(
            phase
              ? { phase }
              : { phase: "applied", statements: JSON.stringify(from) },
          );
        }
        expect(kept).toBeGreaterThan(8);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30_000,
);

it.live(
  "a database that matches old files is not ready",
  () =>
    Effect.gen(function* () {
      const statements = [{ path: "events.sql", sql: table("id UInt64") }];
      const { server, writes } = yield* devServer(
        "/project",
        statements,
        () => {},
      );
      const outcome = yield* apply(
        server,
        { statements, notes: [], tables: [] },
        "keep",
        () => false,
      ).pipe(connected(server));
      expect(outcome.is).toBe("superseded");
      expect(writes).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "a directory or file that cannot be read is not a deleted one",
  () =>
    Effect.gen(function* () {
      const { root, save, writes, heard } = yield* session((_, answer) =>
        answer(),
      );
      const fs = yield* FileSystem.FileSystem;
      const external = join(root, "external");
      yield* fs.makeDirectory(join(external, "shared"), { recursive: true });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => files.mode(external, 0o755)),
      );
      // Closed, and one that shows names but lets nobody in.
      for (const [mode, column] of [
        [0, "a String"],
        [0o444, "a String, c String"],
      ] as const) {
        files.mode(external, mode);
        yield* save(table("id UInt64, " + column));
        yield* heard("Clickbox cannot read this.");
        files.mode(external, 0o755);
        yield* heard("ADD COLUMN " + column.split(", ").at(-1)!);
      }
      const link = join(external, "linked");
      yield* fs.symlink(join(root, "gone"), link);
      yield* heard("linked: Clickbox cannot read this.");
      yield* fs.remove(link);

      // Reading this would wait for ever.
      const pipe = join(root, "schema/pipe.sql");
      files.pipe(pipe);
      yield* heard("pipe.sql: Clickbox cannot read this.");
      yield* fs.remove(pipe);
      yield* save(table("id UInt64, a String, c String, b String"));
      yield* heard("ADD COLUMN b String");
      expect(writes).not.toContain("DROP DATABASE");
    }).pipe(Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "a project directory that closes for a moment costs nothing",
  () =>
    Effect.gen(function* () {
      const { root, save, reads, writes, heard } = yield* session((_, answer) =>
        answer(),
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => files.mode(root, 0o755)),
      );
      files.mode(root, 0o600);
      yield* heard("Clickbox cannot read this.");
      files.mode(root, 0o755);
      yield* Effect.sleep("600 millis");

      // Close it again after the history entry, before the change itself.
      reads.on = () => {
        if (writes.length !== 1) return;
        reads.on = undefined;
        files.mode(root, 0o600);
        setTimeout(() => files.mode(root, 0o755), 1000);
      };
      yield* save(table("id UInt64, a String"));
      yield* heard("ADD COLUMN a String");
      expect(writes).toEqual([
        "INSERT INTO",
        "INSERT INTO",
        "INSERT INTO",
        "ALTER TABLE",
        "INSERT INTO",
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "stopping before the first write does not recommend a reset",
  () =>
    Effect.gen(function* () {
      const [one, two] = [table("id UInt64"), table("id UInt64, a String")].map(
        (sql) => [{ path: "events.sql", sql }],
      );
      const said: string[] = [];
      const { error } = console;
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          console.error = (line: string) => void said.push(line);
        }),
        () => Effect.sync(() => void (console.error = error)),
      );
      for (const [from, to] of [
        [one, two],
        [two, one],
      ]) {
        // This request comes just before the first look at the marker. Planning is done, which
        // takes two more to look for files of an earlier column.
        const first = from === one ? 7 : 5;
        for (const written of [false, true]) {
          said.length = 0;
          const { server, writes, reads, replace } = yield* devServer(
            "/project",
            from!,
            () => {},
          );
          // A reset writes its history table before the first entry.
          const entries = from === one ? 1 : 2;
          let stop = () => {};
          reads.on = (count) => {
            if (written ? writes.length < entries : count < first) return;
            reads.on = undefined;
            // Before the answer, so the change can go no further than this.
            replace();
            stop();
          };
          const fiber = yield* apply(
            server,
            { statements: to!, notes: [], tables: [] },
            "resetRisky",
            () => true,
          ).pipe(connected(server), Effect.forkScoped);
          stop = () => fiber.interruptUnsafe();
          yield* Fiber.await(fiber);
          expect(writes.length > 0).toBe(written);
          expect(said.join("\n").includes("Stopped before")).toBe(written);
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  20_000,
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
      yield* fs.writeFileString(join(nested, "totals.sql"), totals);
      // The reader takes a directory with such a name for a migration.
      const dated = join(root, "schema/20260101000000_first");
      yield* fs.makeDirectory(dated);
      yield* fs.writeFileString(
        join(dated, "001_events.sql"),
        table("id UInt64"),
      );
      const copy = yield* settled(migrations);
      yield* fs.writeFileString(join(dated, "requires.json"), "not JSON");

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
      expect(take(migrations).key).not.toBe(copy.key);
      yield* fs.remove(join(dated, "requires.json"));
      expect(take(migrations).key).toBe(copy.key);
    }).pipe(Effect.provide(NodeServices.layer)),
  20_000,
);

it.live("a round names a byte that is not UTF-8", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    const migrations = join(root, "migrations");
    const file = join(root, "schema/events.sql");
    yield* fs.makeDirectory(join(root, "schema"));
    const read = Effect.fn(function* (text: string) {
      yield* fs.writeFile(file, Buffer.from(text, "latin1"));
      const files = take(migrations);
      const error = yield* desired(migrations).pipe(using(files), Effect.flip);
      return { key: files.key, message: String(error) };
    });
    const one = yield* read("-- \xff\n" + table("id UInt64"));
    expect(one.message).toContain(
      file + ": The byte 0xFF at line 1, column 4 is not UTF-8.",
    );
    // Every edit is another version, also behind the first such byte.
    const two = yield* read("-- \xffa\n" + table("id UInt64"));
    expect(two.key).not.toBe(one.key);
    yield* fs.writeFile(join(root, "schema/a.sql"), Buffer.of(0x0a, 0xfe));
    const both = yield* read("-- \xff");
    expect(both.message).toContain("schema/a.sql: The byte 0xFE at line 2");
    expect(both.message).toContain(file + " (0xFF at line 1, column 4)");
    yield* fs.remove(join(root, "schema/a.sql"));

    // A copy with the character itself needs no file any more.
    yield* fs.writeFileString(file, "-- \uFFFD\n" + table("id UInt64"));
    const files = take(migrations);
    yield* fs.remove(file);
    const { statements } = yield* desired(migrations).pipe(using(files));
    expect(statements).toHaveLength(1);
  }).pipe(Effect.provide(NodeServices.layer)),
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
        { statements, notes: [], tables: [] },
        "reset",
        () => true,
      ).pipe(connected(server), Effect.flip);
      expect(String(failure)).toContain("Nothing was changed");
      expect(writes).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  20_000,
);

/** A project with these seed files, and the tables it can fill. */
const seeded = Effect.fn(function* (
  seeds: Record<string, string | Uint8Array>,
) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped();
  yield* fs.makeDirectory(join(root, "seed"));
  for (const [name, text] of Object.entries(seeds))
    yield* fs.writeFile(join(root, "seed", name), Buffer.from(text));
  return {
    root,
    seeds: readSeeds(join(root, "migrations"), ["events", "users"]),
  };
});

it.live(
  "a mistake in seed/ is found before a reset deletes anything",
  () =>
    Effect.gen(function* () {
      const old = [{ path: "events.sql", sql: table("id UInt64") }];
      const wanted = { statements: old, notes: [], tables: ["events"] };
      for (const [name, reason, source = "SELECT 1"] of [
        ["event.sql", "There is no table event in schema/."],
        ["events.json", "Expected <table>.sql"],
        ["events", "Expected <table>.sql"],
        [
          "events.sql",
          "This INSERT is into users, but the file is named after events.",
          "INSERT INTO users VALUES (1)",
        ],
        // Also with an error after the name.
        [
          "events.sql",
          "This INSERT is into users, but the file is named after events.",
          "INSERT INTO users SELECT 1 FRM numbers(1)",
        ],
        [
          "events.sql",
          "This INSERT is into `dev.events`, but",
          "INSERT INTO `dev.events` VALUES (1)",
        ],
        [
          "events.sql",
          "The byte 0xFF at line 1, column 1 is not UTF-8.",
          Buffer.of(0xff),
        ],
      ] as const) {
        const { seeds } = yield* seeded({ [name]: source });
        const { server, writes } = yield* devServer("/project", old, () => {});
        const failure = yield* apply(
          server,
          wanted,
          "reset",
          () => true,
          seeds,
        ).pipe(connected(server), Effect.flip);
        expect(String(failure)).toContain("seed/" + name);
        expect(String(failure)).toContain(reason);
        expect(writes).toEqual([]);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "loads seed/ in the order of its names, and only for a new database",
  () =>
    Effect.gen(function* () {
      const old = [{ path: "events.sql", sql: table("id UInt64") }];
      const wanted = { statements: old, notes: [], tables: ["events"] };
      const { root, seeds } = yield* seeded({
        "02_events.csv": "2\n",
        "01_users.sql": "SELECT 1",
        "events.sql":
          "SELECT number FROM numbers({offset:UInt64}, {size:UInt64})",
        ".DS_Store": "",
      });
      const kept = yield* devServer("/project", old, () => {});
      const unchanged = yield* apply(
        kept.server,
        wanted,
        "keep",
        () => true,
        seeds,
      ).pipe(connected(kept.server));
      expect(unchanged.is).toBe("unchanged");
      expect(kept.writes).toEqual([]);

      const { server, history, loads } = yield* devServer(
        "/project",
        old,
        () => {},
      );
      const reset = yield* apply(
        server,
        wanted,
        "reset",
        () => true,
        seeds,
      ).pipe(connected(server));
      expect(loads).toEqual([
        "INSERT INTO users SELECT 1",
        // The query is in the address and the file is the body.
        "INSERT INTO events FORMAT CSV2",
        ...[0, 200, 400, 600, 800].map(
          (offset) =>
            "INSERT INTO events SELECT number FROM numbers({offset:UInt64}, {size:UInt64}) " +
            offset +
            " 200",
        ),
      ]);
      expect(reset).toMatchObject({
        is: "reset",
        seeded: ["users (3 rows)", "events (3 rows)"],
      });
      expect(history.at(-1)!.phase).toBe("applied");

      // One that fails leaves an incomplete database, never a second attempt.
      const broken = yield* devServer("/project", old, () => {});
      broken.fail("users");
      const failure = yield* apply(
        broken.server,
        wanted,
        "reset",
        () => true,
        seeds,
      ).pipe(connected(broken.server), Effect.flip);
      expect(String(failure)).toContain("seed/01_users.sql");
      expect(String(failure)).toContain("The database is incomplete.");
      expect(broken.loads).toHaveLength(1);
      expect(broken.history.at(-1)!.phase).toBe("creating");

      const fs = yield* FileSystem.FileSystem;
      yield* fs.remove(join(root, "seed"), { recursive: true });
      expect(yield* seeds).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "a changed seed file only offers a reset",
  () =>
    Effect.gen(function* () {
      const { root, writes, keys, heard } = yield* session(() => {});
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(join(root, "seed"));
      yield* fs.writeFileString(join(root, "seed/events.sql"), "SELECT 1");
      yield* heard("seed/ has changed.");
      yield* Effect.sleep("600 millis");
      expect(writes).toEqual([]);
      keys.reset = true;
      yield* heard("Created 1 object · seeded events");
    }).pipe(Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "a directory link to itself does not keep the session busy",
  () =>
    Effect.gen(function* () {
      const { root, save, heard, fiber } = yield* session((_, answer) =>
        answer(),
      );
      const fs = yield* FileSystem.FileSystem;
      const links = ["one", "two"].map((name) => join(root, "schema", name));
      for (const link of links) yield* fs.symlink(join(root, "schema"), link);
      yield* heard("one: Clickbox cannot read this.");
      for (const link of links) yield* fs.remove(link);
      yield* save(table("id UInt64, a String"));
      yield* heard("ADD COLUMN a String");
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "says again that queries are not checked if the problem comes back",
  () =>
    Effect.gen(function* () {
      const { root, save, heard } = yield* session((_, answer) => answer());
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(join(root, "queries"));
      yield* fs.writeFileString(
        join(root, "queries/ids.sql"),
        "SELECT id FROM events\n",
      );
      const cwd = process.cwd();
      yield* Effect.acquireRelease(
        Effect.sync(() => process.chdir(root)),
        () => Effect.sync(() => process.chdir(cwd)),
      );
      const broken = join(root, "queries/broken.sql");
      yield* fs.symlink(join(root, "gone.sql"), broken);
      yield* save(table("id UInt64, a String"));
      yield* heard("Queries are not checked.");
      yield* fs.remove(broken);
      yield* save(table("id UInt64, a String, b String"));
      yield* heard("no errors");
      yield* fs.symlink(join(root, "gone.sql"), broken);
      yield* save(table("id UInt64, a String, b String, c String"));
      yield* heard("Queries are not checked.");
    }).pipe(Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "a seed file that changes withdraws the offer of a reset",
  () =>
    Effect.gen(function* () {
      const { root, writes, keys, reads, loads, heard } = yield* session(
        () => {},
      );
      const fs = yield* FileSystem.FileSystem;
      const seed = join(root, "seed/events.sql");
      yield* fs.makeDirectory(join(root, "seed"));
      yield* fs.writeFileString(seed, "SELECT 1");
      yield* heard("seed/ has changed.");
      yield* fs.writeFileString(seed, "SELECT 23");
      keys.reset = true;
      yield* heard("so r was not used");
      yield* heard("seed/ has changed.");
      expect(writes).toEqual([]);

      // This change comes after the answer, but before the drop.
      reads.on = () => {
        if (writes.length !== 2) return;
        reads.on = undefined;
        files.write(seed, "SELECT 456");
      };
      keys.reset = true;
      yield* heard("so r was not used");
      yield* heard("seed/ has changed.");
      expect(writes).not.toContain("DROP DATABASE");
      expect(loads).toEqual([]);
      keys.reset = true;
      yield* heard("seeded events");
      expect(loads).toEqual(["INSERT INTO events SELECT 456"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "stopping after the last history entry does not recommend a reset",
  () =>
    Effect.gen(function* () {
      const said: string[] = [];
      const { error } = console;
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          console.error = (line: string) => void said.push(line);
        }),
        () => Effect.sync(() => void (console.error = error)),
      );
      const old = [{ path: "events.sql", sql: table("id UInt64") }];
      const { seeds } = yield* seeded({ "events.sql": "SELECT 1" });
      const { server, reads, history } = yield* devServer(
        "/project",
        old,
        () => {},
      );
      let stop = () => {};
      reads.on = () => {
        // Only the number of rows is read after this.
        if (history.length > 1 && history.at(-1)!.phase === "applied") stop();
      };
      const fiber = yield* apply(
        server,
        { statements: old, notes: [], tables: ["events"] },
        "reset",
        () => true,
        seeds,
      ).pipe(connected(server), Effect.forkScoped);
      stop = () => fiber.interruptUnsafe();
      const exit = yield* Fiber.await(fiber);
      expect(exit._tag).toBe("Failure");
      expect(history.at(-1)!.phase).toBe("applied");
      expect(said).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "a data file that becomes a pipe or disappears stops the reset, not the exit",
  () =>
    Effect.gen(function* () {
      const old = [{ path: "events.sql", sql: table("id UInt64") }];
      for (const pipe of [true, false]) {
        const { root, seeds } = yield* seeded({ "events.csv": "1\n" });
        const { server, reads, writes, loads } = yield* devServer(
          "/project",
          old,
          () => {},
        );
        reads.on = () => {
          if (!writes.includes("DROP DATABASE")) return;
          reads.on = undefined;
          files.remove(join(root, "seed/events.csv"));
          if (pipe) files.pipe(join(root, "seed/events.csv"));
        };
        const failure = yield* apply(
          server,
          { statements: old, notes: [], tables: ["events"] },
          "reset",
          () => true,
          seeds,
        ).pipe(connected(server), Effect.flip, Effect.timeout("5 seconds"));
        expect(String(failure)).toContain("seed/events.csv");
        expect(String(failure)).not.toContain("may have run");
        expect(loads).toEqual([]);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "no seed goes to another server that takes the port",
  () =>
    Effect.gen(function* () {
      const old = [{ path: "events.sql", sql: table("id UInt64") }];
      const { seeds } = yield* seeded({
        "events.sql":
          "SELECT number FROM numbers({offset:UInt64}, {size:UInt64})",
      });
      const { server, reads, loads, replace } = yield* devServer(
        "/project",
        old,
        () => {},
      );
      reads.on = () => {
        if (loads.length === 2) replace();
      };
      const failure = yield* apply(
        server,
        { statements: old, notes: [], tables: ["events"] },
        "reset",
        () => true,
        seeds,
      ).pipe(connected(server), Effect.flip);
      expect(String(failure)).toContain("did not identify itself");
      expect(loads).toHaveLength(2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  20_000,
);

it.live(
  "a table that is added in place stays empty",
  () =>
    Effect.gen(function* () {
      const { root, loads, heard } = yield* session(() => {});
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(join(root, "seed"));
      yield* fs.writeFileString(join(root, "seed/users.sql"), "SELECT 1");
      yield* fs.writeFileString(
        join(root, "schema/users.sql"),
        table("id UInt64").replace("events", "users"),
      );
      yield* heard("CREATE TABLE users");
      yield* heard("seed/ has changed.");
      expect(loads).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer)),
  20_000,
);
