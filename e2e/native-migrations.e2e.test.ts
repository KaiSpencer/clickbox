import { join } from "node:path";
import { expect } from "@effect/vitest";
import { Effect, FileSystem } from "effect";
import { database, serverTests, emptyProject } from "./server.ts";
import { run } from "./fixtures.ts";

const base = "CREATE TABLE m (id UInt64) ENGINE=Memory";
const table = (fields: string, partition = "") =>
  "CREATE TABLE m (id UInt64" +
  fields +
  ") ENGINE=MergeTree " +
  partition +
  "ORDER BY id";
const replay = /Unsupported embedded replay/;

// The server accepts every sequence. Replay validates the original DDL,
// adoption sees only the final, server-normalized table definition.
const probes = [
  { name: "simple", sql: [table("")] },
  { name: "codec", sql: [table(" CODEC(ZSTD(3))")] },
  { name: "partition", sql: [table("", "PARTITION BY id ")] },
  {
    name: "default",
    sql: [table(", name String DEFAULT 'anon'")],
  },
  { name: "nested", sql: [table(", n Nested(k String,v UInt64)")] },
  { name: "enum", sql: [table(", e Enum8('ok'=1)")] },
  {
    name: "add codec",
    sql: [base, "ALTER TABLE m ADD COLUMN label String CODEC(ZSTD(3))"],
    replay,
  },
  {
    name: "uuid",
    sql: [base.replace("m (", "m UUID '" + crypto.randomUUID() + "' (")],
    replay,
  },
  { name: "add", sql: [base, "ALTER TABLE m ADD COLUMN label String"] },
  {
    name: "modify",
    sql: [base, "ALTER TABLE m MODIFY COLUMN id UInt32"],
    replay,
  },
  {
    name: "add default",
    sql: [base, "ALTER TABLE m ADD COLUMN label String DEFAULT 'abc'"],
  },
];
serverTests("existing schemas", (it) => {
  for (const probe of probes)
    it.effect(probe.name, () =>
      Effect.gen(function* () {
        const { client, url } = yield* database;
        for (const query of probe.sql)
          yield* Effect.promise(() => client.command({ query }));
        const fs = yield* FileSystem.FileSystem;
        const tmp = yield* fs.makeTempDirectoryScoped();
        const history = join(tmp, "history");
        const migration = join(history, "20261219000000_test");
        yield* fs.makeDirectory(migration, { recursive: true });
        yield* fs.writeFileString(
          join(migration, "migration.sql"),
          probe.sql.join(";\n"),
        );
        const cli = (args: string[], failure?: RegExp) =>
          run(
            [
              "node",
              "../packages/cli/dist/index.js",
              "migrate",
              ...args,
              "--json",
            ],
            url,
            failure,
          );
        const checked = yield* cli(["check", history], probe.replay);
        if (checked)
          expect(JSON.parse(checked.stdout)).toEqual({
            replayed: probe.sql.length,
          });
        const adopted = yield* cli([
          "adopt",
          join(tmp, "exported"),
          "--table",
          "m",
        ]);
        expect(JSON.parse(adopted!.stdout).objects).toEqual(["m"]);
      }),
    );
});

serverTests("native schema transitions", (it) => {
  it.effect(
    "preserves rows through defaults, widening and rename, then explicitly drops",
    () =>
      Effect.gen(function* () {
        const { exec, command, rows, ddl, file, journal } = yield* emptyProject;
        const apply = Effect.fn("applyReviewed")(function* () {
          const plan = yield* exec(["migrate", "plan"]);
          expect(plan.confirmation).toBeTruthy();
          yield* exec(["migrate", "apply", "--confirm", plan.confirmation]);
        });
        const loseAcknowledgement = Effect.fn("loseAcknowledgement")(function* (
          name: string,
        ) {
          const [row] = yield* rows(
            "SELECT attempt FROM " +
              journal +
              " WHERE database_name=currentDatabase() AND phase='succeeded' AND endsWith(path,'_" +
              name +
              "/migration.sql')",
          );
          if (!row || typeof row !== "object" || !("attempt" in row))
            throw new Error("Missing acknowledgement");
          const attempt = String(row.attempt);
          yield* command(
            "ALTER TABLE " +
              journal +
              " DELETE WHERE attempt='" +
              attempt +
              "' AND phase='succeeded' SETTINGS mutations_sync=1",
          );
          yield* exec(["migrate", "apply"], /Unknown outcome/);
          return attempt;
        });
        yield* ddl(", n UInt8 DEFAULT 7");
        yield* exec(["migrate", "generate", "initial"]);
        yield* exec(["migrate", "apply"]);
        yield* command("INSERT INTO events VALUES (1,255)");
        yield* ddl(", n UInt8 DEFAULT 8");
        yield* exec(["migrate", "generate", "change_default"]);
        yield* apply();
        yield* command("INSERT INTO events (id) VALUES (2)");
        yield* ddl(", n UInt16 DEFAULT 8");
        yield* exec(["migrate", "generate", "widen"], /allow-rewrite/);
        const widened = yield* exec([
          "migrate",
          "generate",
          "widen",
          "--allow-rewrite",
        ]);
        expect(widened.changes[0].dataImpact).toBe("rewrite");
        yield* apply();
        const rewriteAttempt = yield* loseAcknowledgement("widen");
        // Stored parts prove the rewrite. No query log entry is needed.
        yield* exec(["migrate", "resolve", rewriteAttempt]);
        yield* ddl(", n UInt16");
        yield* exec(["migrate", "generate", "remove_default"]);
        yield* apply();
        yield* file(
          "schema/events.sql",
          "CREATE TABLE archive (id UInt32,n UInt16) ENGINE=MergeTree ORDER BY id",
        );
        yield* exec([
          "migrate",
          "generate",
          "move",
          "--rename-table",
          "events=archive",
        ]);
        yield* apply();
        const renameAttempt = yield* loseAcknowledgement("move");
        yield* command("CREATE TABLE impostor AS archive");
        yield* command("EXCHANGE TABLES impostor AND archive");
        yield* exec(
          ["migrate", "resolve", renameAttempt],
          /Cannot prove rename identity/,
        );
        yield* command("EXCHANGE TABLES impostor AND archive");
        yield* exec(["migrate", "resolve", renameAttempt]);
        expect(yield* rows("SELECT n FROM archive ORDER BY id")).toEqual([
          { n: 255 },
          { n: 8 },
        ]);
        yield* ddl("");
        yield* exec(
          ["migrate", "generate", "discard", "--drop-table", "archive"],
          /allow-destructive/,
        );
        yield* exec([
          "migrate",
          "generate",
          "discard",
          "--drop-table",
          "archive",
          "--allow-destructive",
        ]);
        yield* apply();
        expect((yield* exec(["schema", "diff"])).changes).toEqual([]);
        expect((yield* exec(["migrate", "apply"])).applied).toEqual([]);
        expect((yield* exec(["migrate", "generate", "noop"])).sql).toEqual([]);
      }),
    60000,
  );
});
serverTests("schema approval", (it) => {
  it.effect(
    "invalidates a destructive push if an identical table replaces the original",
    () =>
      Effect.gen(function* () {
        const { exec, command, file } = yield* emptyProject;
        yield* exec(["migrate", "generate", "initial"]);
        yield* exec(["migrate", "apply"]);
        yield* file(
          "schema/events.sql",
          "CREATE TABLE other (id UInt32) ENGINE=Memory",
        );
        const args = [
          "schema",
          "push",
          "--drop-table",
          "events",
          "--allow-destructive",
        ];
        const preview = yield* exec(args);
        yield* command("CREATE TABLE other_events AS events");
        yield* command("EXCHANGE TABLES events AND other_events");
        yield* exec(
          [...args, "--confirm", preview.confirmation],
          /Stale approval/,
        );
      }),
  );
});

serverTests("table ownership", (it) => {
  it.effect(
    "rejects occupied rename targets and unmanaged dependents before dispatch",
    () =>
      Effect.gen(function* () {
        const { exec, command, file } = yield* emptyProject;
        yield* exec(["migrate", "generate", "initial"]);
        yield* exec(["migrate", "apply"]);
        yield* file(
          "schema/events.sql",
          "CREATE TABLE archive (id UInt32) ENGINE=MergeTree ORDER BY id",
        );
        yield* exec([
          "migrate",
          "generate",
          "move",
          "--rename-table",
          "events=archive",
        ]);
        yield* command("CREATE TABLE archive (id UInt32) ENGINE=Memory");
        yield* exec(["migrate", "plan"], /Occupied rename destination/);
        yield* command("DROP TABLE archive");
        yield* command(
          "CREATE MATERIALIZED VIEW dependent ENGINE=Memory AS SELECT id FROM events",
        );
        yield* exec(["migrate", "plan"], /Live dependency/);
        yield* command("DROP VIEW dependent");
        yield* command("CREATE TABLE upstream (id UInt32) ENGINE=Memory");
        yield* command(
          "CREATE MATERIALIZED VIEW incoming TO events AS SELECT id FROM upstream",
        );
        yield* exec(["migrate", "plan"], /writes into events/);
      }),
  );
});

serverTests("managed view dependencies", (it) => {
  it.effect(
    "keeps unrelated column edits replayable and blocks referenced edits",
    () =>
      Effect.gen(function* () {
        const { exec, ddl, file, command, rows } = yield* emptyProject;
        yield* ddl(", country String, unused String");
        yield* file(
          "schema/summary.sql",
          "CREATE TABLE summary (country String) ENGINE=Memory; CREATE MATERIALIZED VIEW countries TO summary AS SELECT country FROM events",
        );
        yield* exec(["migrate", "generate", "initial"]);
        yield* exec(["migrate", "apply"]);
        yield* ddl(", country String");
        yield* exec(["migrate", "generate", "remove", "--allow-destructive"]);
        const { confirmation } = yield* exec(["migrate", "plan"]);
        yield* exec(["migrate", "apply", "--confirm", confirmation]);
        yield* command("INSERT INTO events VALUES (1,'GB')");
        expect(yield* rows("SELECT country FROM summary")).toEqual([
          { country: "GB" },
        ]);
        yield* ddl(", country String DEFAULT 'unknown'");
        yield* exec(
          ["migrate", "generate", "edit", "--preview"],
          /Dependent materialized view countries/,
        );
      }),
  );
});
