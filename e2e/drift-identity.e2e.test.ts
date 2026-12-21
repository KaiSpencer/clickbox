import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { drifted, neighbour, refusal } from "./drift/fixtures.ts";
import { serverTests } from "./server.ts";

// Replaced tables, stale approvals and objects Clickbox does not manage.
serverTests("Drift kinds", (it) => {
  it.effect(
    "a changed sorting key still requires a rebuild after accepting a replacement",
    () =>
      Effect.gen(function* () {
        const project = yield* drifted([
          "CREATE TABLE events_new (id UInt32, name String DEFAULT 'none', n UInt32, ts DateTime) ENGINE=MergeTree ORDER BY (n, id)",
          "INSERT INTO events_new SELECT * FROM events",
          "EXCHANGE TABLES events AND events_new",
          "DROP TABLE events_new",
        ]);
        const diff = yield* project.refused(["schema", "diff"]);
        expect(diff.changes).toEqual([
          {
            name: "events",
            change: "changed",
            before: expect.stringContaining("ORDER BY id SETTINGS"),
            after: expect.stringContaining("ORDER BY (n, id) SETTINGS"),
          },
          {
            name: "events",
            change: "replaced",
            before: expect.any(String),
            after: expect.any(String),
          },
        ]);
        const preview = yield* project.ok(["schema", "accept"]);
        yield* project.ok([
          "schema",
          "accept",
          "--confirm",
          preview.confirmation,
        ]);
        for (const action of ["accept", "restore"] as const)
          yield* refusal(project, action, {
            refused: /^events: rebuild_required: /,
            code: "rebuild_required",
          });
      }),
  );

  it.effect(
    "detects repeated replacements and accepts only the reviewed identity",
    () =>
      Effect.gen(function* () {
        const project = yield* drifted([]);
        const replace = Effect.gen(function* () {
          yield* project.command("CREATE TABLE replacement AS events");
          yield* project.command("EXCHANGE TABLES events AND replacement");
          yield* project.command("DROP TABLE replacement");
        });
        yield* replace;
        const diff = yield* project.refused(["schema", "diff"]);
        expect(diff.changes).toEqual([
          {
            name: "events",
            change: "replaced",
            before: expect.any(String),
            after: expect.any(String),
          },
        ]);
        expect(diff.changes[0].before).not.toBe(diff.changes[0].after);
        expect((yield* project.refused(["migrate", "plan"])).error).toMatch(
          /Managed schema drift/,
        );
        expect((yield* project.refused(["schema", "restore"])).error).toMatch(
          /Replaced managed table/,
        );
        const stale = yield* project.ok(["schema", "accept"]);
        yield* replace;
        expect(
          (yield* project.refused([
            "schema",
            "accept",
            "--confirm",
            stale.confirmation,
          ])).error,
        ).toMatch(/Stale approval/);
        for (let i = 0; i < 2; i++) {
          if (i) yield* replace;
          const preview = yield* project.ok(["schema", "accept"]);
          expect(preview.sql).toEqual([]);
          expect(preview.confirmation).toMatch(/^[0-9a-f]{20}$/);
          yield* project.ok([
            "schema",
            "accept",
            "--confirm",
            preview.confirmation,
          ]);
          yield* project.ok(["schema", "diff"]);
        }
        expect((yield* project.ok(["migrate", "status"])).applied).toBe(3);
        yield* project.clean();
      }),
  );
});

serverTests("Drift boundaries", (it) => {
  it.effect(
    "objects Clickbox does not manage never cause drift or block apply",
    () =>
      Effect.gen(function* () {
        const project = yield* drifted([
          "CREATE TABLE scratch (id UInt32) ENGINE=MergeTree ORDER BY id",
          "CREATE TABLE scratch_sink (id UInt32) ENGINE=Memory",
          "CREATE MATERIALIZED VIEW scratch_feed TO scratch_sink AS SELECT id FROM scratch",
          "CREATE VIEW scratch_view AS SELECT id FROM scratch",
        ]);
        const other = yield* neighbour;
        // Same names as the managed objects, different definitions.
        yield* other.command(
          `CREATE TABLE ${other.name}.events (id UInt64, extra String) ENGINE=MergeTree ORDER BY id`,
        );
        yield* other.command(
          `CREATE TABLE ${other.name}.totals (id UInt64) ENGINE=Memory`,
        );
        yield* other.command(
          `CREATE MATERIALIZED VIEW ${other.name}.counts TO ${other.name}.totals AS SELECT id FROM ${other.name}.events`,
        );
        yield* project.clean();
        yield* project.addMigration(
          "drop_n",
          "ALTER TABLE events DROP COLUMN n",
        );
        const plan = yield* project.ok(["migrate", "plan"]);
        yield* project.ok(["migrate", "apply", "--confirm", plan.confirmation]);
        expect(yield* project.run(["schema", "diff"])).toEqual({
          code: 0,
          out: { changes: [] },
        });
        for (const table of ["scratch", "scratch_sink", "scratch_feed"])
          expect(yield* project.exists(table)).toBe(1);
      }),
  );

  it.effect(
    "a materialized view in another database that writes into a managed table blocks apply and is named",
    () =>
      Effect.gen(function* () {
        const project = yield* drifted([]);
        const other = yield* neighbour;
        const target = new URL(project.url).pathname.slice(1);
        yield* other.command(
          `CREATE TABLE ${other.name}.src (id UInt32) ENGINE=MergeTree ORDER BY id`,
        );
        yield* other.command(
          `CREATE MATERIALIZED VIEW ${other.name}.feed TO ${target}.events AS SELECT id FROM ${other.name}.src`,
        );
        // Unmanaged and elsewhere, so not drift.
        expect((yield* project.run(["schema", "diff"])).out).toEqual({
          changes: [],
        });
        const name = yield* project.addMigration(
          "drop_n",
          "ALTER TABLE events DROP COLUMN n",
        );
        const message =
          name +
          "/migration.sql: Live dependency from " +
          other.name +
          ".feed writes into events.";
        expect((yield* project.refused(["migrate", "plan"])).error).toBe(
          message,
        );
        expect((yield* project.refused(["migrate", "apply"])).error).toBe(
          message,
        );
        expect(
          yield* project.rows(
            "SELECT name FROM system.columns WHERE database = currentDatabase() AND table = 'events' AND name = 'n'",
          ),
        ).toEqual([{ name: "n" }]);
      }),
  );

  // The server's own dependency columns list only the table that triggers a
  // view, so these reads come from the definition.
  it.effect.each([
    [
      "a join",
      "SELECT m.id AS id FROM raw AS m JOIN events AS e ON e.id = m.id",
    ],
    [
      "a subquery in WITH",
      "WITH known AS (SELECT id FROM events) SELECT id FROM raw WHERE id IN (SELECT id FROM known)",
    ],
    ["IN", "SELECT id FROM raw WHERE id IN events_ids"],
    [
      "IN with a wildcard",
      "SELECT id FROM raw WHERE id IN (SELECT * FROM events_ids)",
    ],
    [
      "a join that uses the new name",
      "SELECT id FROM (SELECT id, 1 AS extra FROM raw) AS r JOIN events_ids AS i ON r.id = i.id WHERE extra = 1",
      "VIEW feed",
    ],
    [
      "merge()",
      "SELECT id FROM raw UNION ALL SELECT * FROM merge(currentDatabase(), '^events_ids$')",
      "VIEW feed",
    ],
    [
      "a wildcard argument",
      "SELECT toUInt32(COLUMNS('.')) AS id FROM events_ids",
      "VIEW feed",
    ],
    [
      "an ordinary view",
      "SELECT id FROM raw UNION ALL SELECT * FROM events_ids",
      "VIEW feed",
    ],
  ] as const)(
    "an unmanaged view that reads a table through %s blocks",
    ([, sql, object = "MATERIALIZED VIEW feed TO sink"]) =>
      Effect.gen(function* () {
        const project = yield* drifted([]);
        const table = sql.includes("events_ids") ? "events_ids" : "events";
        if (table !== "events") {
          yield* project.addMigration(
            "ids",
            "CREATE TABLE events_ids (id UInt32) ENGINE=MergeTree ORDER BY id",
          );
          yield* project.exec(["migrate", "apply"]);
        } else {
          // Leave the unmanaged view as the only dependency.
          yield* project.addMigration("drop_counts", "DROP VIEW counts");
          const plan = yield* project.ok(["migrate", "plan"]);
          yield* project.ok([
            "migrate",
            "apply",
            "--confirm",
            plan.confirmation,
          ]);
        }
        yield* project.command(
          "CREATE TABLE raw (id UInt32) ENGINE=MergeTree ORDER BY id",
        );
        yield* project.command(
          "CREATE TABLE sink (id UInt32) ENGINE=MergeTree ORDER BY id",
        );
        yield* project.command("CREATE " + object + " AS " + sql);
        // Every query on events_ids fails or changes with another column.
        const added = yield* project.addMigration(
          "add",
          "ALTER TABLE " + table + " ADD COLUMN extra UInt8",
        );
        if (table === "events_ids") {
          const widened = yield* project.refused(["migrate", "plan"]);
          expect(widened.error).toMatch(
            /feed (needs events_ids to keep its number of columns|reads events_ids and already uses the name extra)/,
          );
          yield* project.setAside(added);
        } else yield* project.exec(["migrate", "apply"]);
        yield* project.addMigration("drop", "DROP TABLE " + table);
        const result = yield* project.refused(["migrate", "plan"]);
        expect(result.error).toMatch(
          new RegExp("Live dependency from \\S+\\.feed reads " + table),
        );
        expect(yield* project.exists(table)).toBe(1);
      }),
  );

  // liveDependencies reads every materialized view on the server, including
  // those other tests create in parallel. Only views that write into this
  // database may block.
  it.effect(
    "a materialized view in another database that touches no managed table does not block",
    () =>
      Effect.gen(function* () {
        const project = yield* drifted([]);
        const other = yield* neighbour;
        yield* other.command(
          `CREATE TABLE ${other.name}.events (id UInt32, n UInt32) ENGINE=MergeTree ORDER BY id`,
        );
        yield* other.command(
          `CREATE TABLE ${other.name}.sink (id UInt32) ENGINE=Memory`,
        );
        yield* other.command(
          `CREATE MATERIALIZED VIEW ${other.name}.feed TO ${other.name}.sink AS SELECT id FROM ${other.name}.events`,
        );
        yield* other.command(
          `CREATE MATERIALIZED VIEW ${other.name}.inner_feed ENGINE=Memory AS SELECT n FROM ${other.name}.events`,
        );
        yield* project.addMigration(
          "drop_n",
          "ALTER TABLE events DROP COLUMN n",
        );
        const plan = yield* project.ok(["migrate", "plan"]);
        expect(
          (yield* project.ok([
            "migrate",
            "apply",
            "--confirm",
            plan.confirmation,
          ])).applied,
        ).toHaveLength(1);
      }),
  );
});
