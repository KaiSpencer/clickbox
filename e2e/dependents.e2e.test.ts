import { join } from "node:path";
import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { connect, fixture, serverTests } from "./server.ts";

// Objects that Clickbox does not manage and that lose their table when it is
// renamed or dropped. Leave out those that stop a swap in every database, because
// other tests share this server. deploy.test.ts covers them.
serverTests("dependents of a renamed or dropped table", (it) => {
  it.effect("stops for each use and for nothing else", () =>
    Effect.gen(function* () {
      const p = yield* fixture;
      const db = p.database;
      yield* p.addMigration("column", "ALTER TABLE events ADD COLUMN n UInt32");
      yield* p.exec(["migrate", "apply"]);
      for (const name of ["source", "timed"])
        yield* p.command(
          `CREATE TABLE ${name} (id UInt32, ts DateTime) ENGINE=MergeTree ORDER BY id`,
        );
      const client = yield* connect(p.url);
      // The oldest version needs a setting for Alias.
      const needed = (yield* p.rows(
        "SELECT name FROM system.settings WHERE name = 'allow_experimental_alias_table_engine'",
      )) as { name: string }[];
      const impossible: string[] = [];
      const create = (sql: string) =>
        Effect.promise(() =>
          client
            .command({
              query: "CREATE " + sql,
              clickhouse_settings: Object.fromEntries(
                needed.map(({ name }) => [name, 1]),
              ),
            })
            .then(
              () => true,
              (error: Error) => {
                impossible.push(sql + "\n" + error.message);
                return false;
              },
            ),
        );
      const remove = (sql: string) =>
        p.command(
          `DROP ${/^(DICTIONARY|TABLE)/.exec(sql)?.[0] ?? "VIEW"} x SYNC`,
        );
      const plan = Effect.fnUntraced(function* (
        change: string,
        reason?: RegExp,
      ) {
        const dir = yield* p.addMigration("change", change);
        yield* p.exec(["migrate", "plan"], reason);
        yield* p.fs.remove(join(p.migrations, dir), { recursive: true });
      });
      const changes = [
        "RENAME TABLE events TO events_old",
        "DROP TABLE events",
      ];
      const dictionary = (options: string) =>
        `DICTIONARY x (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(${options})) LAYOUT(FLAT()) LIFETIME(0)`;

      const uses = /Live dependency from \S+\.x uses events\. Review/;
      for (const sql of [
        "TABLE x ENGINE=Alias(events)",
        `TABLE x ENGINE=Alias(${db}.events)`,
        `TABLE x ENGINE=Alias('${db}', 'events')`,
        `TABLE x AS remote('127.0.0.1', '${db}', 'events')`,
        `TABLE x AS merge('${db}', '^events$')`,
        `TABLE x AS view(SELECT id FROM ${db}.events)`,
        `TABLE x AS mergeTreeIndex('${db}', 'events')`,
        `TABLE x AS loop('${db}', 'events')`,
        `TABLE x (id UInt32, CONSTRAINT k CHECK id IN (SELECT id FROM ${db}.events)) ENGINE=MergeTree ORDER BY id`,
        `TABLE x (id UInt32, PROJECTION p (SELECT id WHERE id IN (SELECT id FROM ${db}.events) ORDER BY id)) ENGINE=MergeTree ORDER BY id`,
        `TABLE x (id UInt32, y UInt8 DEFAULT hasColumnInTable('${db}', 'events', 'id')) ENGINE=MergeTree ORDER BY id`,
        dictionary(`QUERY 'SELECT id FROM merge(\\'${db}\\', \\'^events$\\')'`),
        dictionary(
          `TABLE 'source' DB '${db}' WHERE 'id IN (SELECT id FROM ${db}.events)'`,
        ),
        // The server does not list this one.
        dictionary(`TABLE 'source' DB '${db}' WHERE 'id IN ${db}.events'`),
      ]) {
        if (!(yield* create(sql))) continue;
        // Versions after 26.12 store this one as a Merge table, which has a
        // check of its own.
        const reason = sql.startsWith("TABLE x AS merge(")
          ? /Live dependency from \S+\.x (uses|reads) events\. Review/
          : uses;
        for (const change of changes) yield* plan(change, reason);
        yield* remove(sql);
      }
      // The server lists this one itself.
      const listed = dictionary(
        `QUERY 'SELECT id FROM ${db}.events WHERE {condition}'`,
      );
      expect(yield* create(listed)).toBe(true);
      for (const change of changes)
        yield* plan(change, /Live dependency on events\. Review/);
      yield* remove(listed);
      // What a version cannot create, as in the test for swaps.
      expect(
        impossible.filter(
          (o) =>
            !/^(TABLE x AS (view|loop|mergeTreeIndex)\(|TABLE x \(id UInt32, (PROJECTION|CONSTRAINT))/.test(
              o,
            ),
        ),
      ).toEqual([]);

      // These do not use the table.
      for (const sql of [
        "TABLE x ENGINE=Alias(source)",
        "TABLE x (events UInt32) ENGINE=Memory",
        `TABLE x (events UInt32, CONSTRAINT k CHECK events IN (SELECT id FROM ${db}.source)) ENGINE=MergeTree ORDER BY events`,
        "TABLE x AS numbers(3)",
        dictionary(`TABLE 'source' DB '${db}'`),
        // Another server can have a table with the same name.
        dictionary(`HOST '192.0.2.1' PORT 9000 TABLE 'events' DB '${db}'`),
        `TABLE x (id UInt32) AS remote('192.0.2.1:9000', '${db}', 'events')`,
        // Computed names, which are not certain.
        `TABLE x (id UInt32, y UInt8 DEFAULT hasColumnInTable('${db}', concat('sou', 'rce'), 'id')) ENGINE=MergeTree ORDER BY id`,
        dictionary(
          `QUERY 'SELECT id FROM merge(\\'${db}\\', \\'^sourc[[:alpha:]]$\\')'`,
        ),
        "DICTIONARY x (id UInt64) PRIMARY KEY id SOURCE(HTTP(URL 'http://127.0.0.1/events' FORMAT 'TSV')) LAYOUT(FLAT()) LIFETIME(0)",
        "TABLE x (id UInt32) ENGINE=URL('http://127.0.0.1/events', 'TSV')",
      ]) {
        const made = yield* create(sql);
        if (!made && sql.includes("CONSTRAINT")) continue;
        expect(made, impossible.at(-1)).toBe(true);
        for (const change of changes) yield* plan(change);
        yield* remove(sql);
      }

      // An alias keeps working when a column changes.
      expect(yield* create("TABLE x ENGINE=Alias(events)")).toBe(true);
      yield* plan("ALTER TABLE events DROP COLUMN n");
      yield* plan("ALTER TABLE events RENAME COLUMN n TO m");
      yield* plan("ALTER TABLE events MODIFY COLUMN n UInt64");
      // The drop goes through once the alias is gone.
      yield* remove("TABLE x");
      yield* p.addMigration("change", "DROP TABLE events");
      const { confirmation } = yield* p.exec(["migrate", "plan"]);
      yield* p.exec(["migrate", "apply", "--confirm", confirmation]);
      expect(yield* p.rows("EXISTS TABLE events")).toEqual([{ result: 0 }]);
    }),
  );
});
