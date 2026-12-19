import { join } from "node:path";
import { expect } from "@effect/vitest";
import { Effect, FileSystem } from "effect";
import { database, serverTests } from "./server.ts";
import { run } from "./fixtures.ts";

const base = "CREATE TABLE m (id UInt64) ENGINE=Memory";
const table = (fields: string, partition = "") =>
  "CREATE TABLE m (id UInt64" +
  fields +
  ") ENGINE=MergeTree " +
  partition +
  "ORDER BY id";
const replay = /Unsupported embedded replay/;
const deploy = /Unsupported deployment SQL/;

// The server accepts every sequence. Replay validates the original DDL,
// adoption sees only the final, server-normalized table definition.
const probes = [
  { name: "simple", sql: [table("")] },
  { name: "codec", sql: [table(" CODEC(ZSTD(3))")], replay, deploy },
  { name: "partition", sql: [table("", "PARTITION BY id ")], replay, deploy },
  {
    name: "default",
    sql: [table(", name String DEFAULT 'anon'")],
    replay,
    deploy,
  },
  { name: "nested", sql: [table(", n Nested(k String,v UInt64)")], replay },
  { name: "enum", sql: [table(", e Enum8('ok'=1)")], replay, deploy },
  { name: "add", sql: [base, "ALTER TABLE m ADD COLUMN label String"] },
  {
    name: "modify",
    sql: [base, "ALTER TABLE m MODIFY COLUMN id UInt32"],
    replay: /Expected CREATE TABLE/,
  },
  {
    name: "add default",
    sql: [base, "ALTER TABLE m ADD COLUMN label String DEFAULT 'abc'"],
    replay,
    deploy,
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
        const adopted = yield* cli(
          ["adopt", join(tmp, "exported"), "--table", "m"],
          probe.deploy,
        );
        if (adopted) expect(JSON.parse(adopted.stdout).objects).toEqual(["m"]);
      }),
    );
});
