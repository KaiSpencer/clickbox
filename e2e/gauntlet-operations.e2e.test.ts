import { join } from "node:path";
import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { clickboxJson } from "./fixtures.ts";
import { bets, groupBy, day } from "./gauntlet/model.ts";
import { accepted, perDay, project } from "./gauntlet/project.ts";
import { proxy } from "./proxy.ts";
import { serverTests } from "./server.ts";

const ledger = (columns: string, settings = "") =>
  `CREATE TABLE ledger (id UInt8, odd Array(String) DEFAULT ['; DROP TABLE bets; --', toString(id)], renamed Int16 DEFAULT -7, b Int16 COMMENT 'it''s; -- fine', d UInt16 CODEC(T64, LZ4), payload String${columns}, INDEX \`idx;💥\` (b, d) TYPE minmax) ENGINE = MergeTree ORDER BY id${settings}`;

serverTests("Gauntlet operations", (it) => {
  it.effect(
    "backfills, drift, reverts and reordering work on the same project",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        const { exec, rows, command, approve, file, fs } = p;
        yield* p.created;
        yield* p.bet(0, 2000);
        const { path: evolved } = yield* p.evolve;
        yield* approve("migrate", "apply");
        const all = bets(0, 2000);

        // A generated job over partitions. One batch loses its reply.
        const range = ["--from", "2024-02-28", "--to", "2024-04-21"];
        yield* exec([
          "backfill",
          "create",
          "nights",
          "--view",
          "nights_mv",
          ...range,
          "--strategy",
          "partition",
          "--concurrency",
          "2",
        ]);
        expect((yield* exec(["backfill", "plan", "nights"])).total).toBe(3);
        const insert = /INSERT INTO nights\b/;
        const deaf = yield* proxy(p.url, {
          rules: [{ match: insert, fault: "loseResponse", once: true }],
        });
        yield* clickboxJson(
          ["backfill", "run", "nights", "--ingestion-paused", p.migrations],
          deaf.url,
          /uncertain|unknown/i,
          p.cwd,
        );
        yield* command("SYSTEM FLUSH LOGS query_log");
        yield* exec(["backfill", "resolve", "nights"]);
        expect(
          (yield* exec(["backfill", "resume", "nights", "--ingestion-paused"]))
            .state,
        ).toBe("verified");
        expect(
          yield* rows(
            "SELECT day, toString(sum(bets)) AS bets FROM nights GROUP BY day ORDER BY day",
          ),
        ).toEqual(perDay(all));

        // A branch merges a migration that is older than what is applied.
        const late = yield* p.addMigration(
          "late",
          "ALTER TABLE days MODIFY COMMENT 'late; but welcome'",
        );
        const early = "20200101000000_late";
        yield* fs.rename(join(p.migrations, late), join(p.migrations, early));
        const days = yield* fs.readFileString(join(p.schema, "days.sql"));
        yield* file(
          "schema/days.sql",
          days.trim().replace(/;$/, " COMMENT 'late; but welcome'"),
        );
        yield* exec(["migrate", "apply"], /No table days exists at this point/);
        yield* approve("migrate", "rebase", early);
        yield* exec(["migrate", "apply"]);
        yield* p.clean;

        // A job written by hand that fills aggregate states. A migration waits
        // for it.
        const bounds = "day >= {from:Date} AND day < {to:Date}";
        const direct = `SELECT day, toString(sumMap(map(toString(mood), toUInt64(1)))) AS moods, argMax(id, (stake, id)) AS top FROM bets WHERE ${bounds} GROUP BY day`;
        const merged = `SELECT day, toString(sumMapMerge(moods)) AS moods, argMaxMerge(top) AS top FROM weeks WHERE ${bounds} GROUP BY day`;
        yield* fs.makeDirectory(join(p.dir, "backfills/weeks"));
        yield* file(
          "backfills/weeks/backfill.json",
          JSON.stringify({
            version: 2,
            source: "bets",
            destination: "weeks",
            requires: evolved.split("/").at(-2),
            range: {
              column: "day",
              type: "Date",
              from: "2024-02-28",
              to: "2024-04-21",
            },
            strategy: "range",
            batchSize: { unit: "day", count: 14 },
          }),
        );
        yield* file(
          "backfills/weeks/backfill.sql",
          `INSERT INTO weeks (day, moods, top) SELECT day, sumMapState(map(toString(mood), toUInt64(1))), argMaxState(id, (stake, id)) FROM bets WHERE ${bounds} GROUP BY day`,
        );
        yield* file(
          "backfills/weeks/verify.sql",
          `SELECT NOT EXISTS (${direct} EXCEPT ALL ${merged}) AND NOT EXISTS (${merged} EXCEPT ALL ${direct}) AS ok`,
        );
        const script = yield* p.addMigration(
          "script",
          `/* A comment; with a semicolon */
CREATE TABLE ledger (id UInt8, a Int16 DEFAULT -7, b Int16, d UInt16, payload String) ENGINE = MergeTree ORDER BY id;
INSERT INTO ledger (id, a, b, d, payload) VALUES (1, -32768, 1, 0xFFFF, 'semi;colon -- '' /* \\n\\t\\0🎲'), (2, 32767, -1, 1e3, $$a;'b$$);
ALTER TABLE ledger
  ADD COLUMN IF NOT EXISTS odd Array(String) DEFAULT ['; DROP TABLE bets; --', toString(id)] AFTER id,
  RENAME COLUMN a TO renamed, -- why not
  COMMENT COLUMN b 'it''s; -- fine',
  ADD INDEX \`idx;💥\` (b, d) TYPE minmax FIRST,
  MODIFY COLUMN d CODEC(T64, LZ4)
  SETTINGS alter_sync = 2, mutations_sync = 2;
DROP TABLE IF EXISTS never_was`,
        );
        yield* file(
          `migrations/${script}/requires.json`,
          '{"backfill":"weeks"}',
        );
        yield* file("schema/ledger.sql", ledger(""));
        yield* exec(["migrate", "apply"], /weeks/);
        expect(yield* rows("EXISTS TABLE ledger")).toEqual([{ result: 0 }]);
        yield* exec([
          "backfill",
          "run",
          "weeks",
          "--ingestion-paused",
          "--batches",
          "1",
        ]);
        yield* exec(["backfill", "pause", "weeks"]);
        yield* exec(
          ["backfill", "run", "weeks", "--ingestion-paused"],
          /Pause requested/,
        );
        expect(
          (yield* exec(["backfill", "resume", "weeks", "--ingestion-paused"]))
            .state,
        ).toBe("verified");
        const best = [...groupBy(all, day)].map(([date, own]) => ({
          day: date,
          top: String(own.at(-1)!.id),
        }));
        expect(
          yield* rows(
            "SELECT day, toString(argMaxMerge(weeks.top)) AS top FROM weeks GROUP BY day ORDER BY day",
          ),
        ).toEqual(best);
        yield* exec(["migrate", "apply"]);
        yield* p.clean;
        expect(yield* rows("SELECT * FROM ledger ORDER BY id")).toEqual([
          {
            id: 1,
            odd: ["; DROP TABLE bets; --", "1"],
            renamed: -32768,
            b: 1,
            d: 65535,
            payload: "semi;colon -- ' /* \n\t\0🎲",
          },
          {
            id: 2,
            odd: ["; DROP TABLE bets; --", "2"],
            renamed: 32767,
            b: -1,
            d: 1000,
            payload: "a;'b",
          },
        ]);

        // Another late branch, now that a migration has waited for a job.
        const later = yield* p.addMigration(
          "later",
          "ALTER TABLE ledger MODIFY COMMENT 'later'",
        );
        const before = "20200101000000_later";
        yield* fs.rename(join(p.migrations, later), join(p.migrations, before));
        yield* file("schema/ledger.sql", ledger("", " COMMENT 'later'"));
        yield* approve("migrate", "rebase", before);
        yield* exec(["migrate", "apply"]);
        yield* p.clean;

        // Someone edits the server by hand. Undo what broke a view, an index
        // and a replaced table.
        yield* command(
          "ALTER TABLE days_mv MODIFY QUERY SELECT day, count() AS bets, sum(stake) * 2 AS `sum(stake)` FROM bets GROUP BY day",
        );
        yield* command("ALTER TABLE bets DROP INDEX span");
        yield* command("ALTER TABLE leaders ADD COLUMN extra UInt8");
        expect((yield* exec(["schema", "diff"], /leaders/)) ?? null).toBeNull();
        yield* approve("schema", "restore", ...accepted);
        yield* p.clean;

        // Keep the next change, then revert it.
        const live =
          ", live Array(Nullable(Decimal(9, 2))) DEFAULT [1.5, NULL]";
        yield* command("ALTER TABLE ledger ADD COLUMN" + live.slice(1));
        yield* command(
          "ALTER TABLE ledger MODIFY SETTING merge_with_ttl_timeout = 7200",
        );
        yield* approve("schema", "accept");
        yield* file(
          "schema/ledger.sql",
          ledger(
            live,
            " SETTINGS merge_with_ttl_timeout = 7200 COMMENT 'later'",
          ),
        );
        yield* p.clean;
        const latest = (yield* fs.readDirectory(p.migrations))
          .filter((name) => /^\d/.test(name))
          .sort()
          .at(-1)!;
        yield* exec(["migrate", "revert", latest, ...accepted]);
        yield* file("schema/ledger.sql", ledger("", " COMMENT 'later'"));
        yield* approve("migrate", "apply");
        yield* p.clean;
        expect((yield* exec(["migrate", "status"])).pending).toBe(0);

        // The first job is finished, but its source has changed since.
        yield* command("ALTER TABLE bets MODIFY COMMENT 'by hand'");
        yield* approve("schema", "accept");
        yield* exec(["backfill", "reverify", "nights", "--ingestion-paused"]);
        expect((yield* exec(["backfill", "status", "nights"])).state).toBe(
          "verified",
        );
      }),
    120_000,
  );
});
