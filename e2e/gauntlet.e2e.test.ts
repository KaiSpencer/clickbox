import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { check, clickboxJson, run } from "./fixtures.ts";
import { bets, decimal, groupBy, players, sum } from "./gauntlet/model.ts";
import { perDay, project } from "./gauntlet/project.ts";
import { proxy } from "./proxy.ts";
import { serverTests } from "./server.ts";

// The strangest SQL that Clickbox accepts, in one project that goes through one
// command after another. Other suites test each feature alone. This one tests
// that a feature still works on what the others left behind.
serverTests("Gauntlet", (it) => {
  it.effect(
    "types and runs hostile queries, then evolves with every reply lost",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        const { rows, command } = p;
        yield* p.cli(["init"]);
        yield* p.created;
        yield* p.clean;
        yield* p.bet(0, 2000);

        yield* p.cli(["check", "--offline"]);
        yield* p.cli(["check", "--live"], p.url);
        yield* run([...check], undefined, undefined, p.dir);
        yield* run(
          ["node", "--import", "clickbox-cli/register", "app.ts"],
          p.url,
          undefined,
          p.dir,
        );

        const evolved = yield* p.evolve;
        yield* p.cli(["check", "--source", "desired", "--compare", "history"]);
        const ddl =
          /^\s*(ALTER TABLE|DROP VIEW|CREATE (TABLE|MATERIALIZED VIEW)) (?!IF NOT EXISTS|clickbox)/;
        const deaf = yield* proxy(p.url, {
          rules: [{ match: ddl, fault: "loseResponse" }],
        });
        const lossy = (...args: string[]) =>
          clickboxJson([...args, p.migrations], deaf.url, undefined, p.cwd);
        for (;;) {
          const plan = yield* lossy("migrate", "plan");
          if (!plan.pending) break;
          const before = deaf.sent(ddl).length;
          yield* Effect.flip(
            lossy(
              "migrate",
              "apply",
              ...(plan.confirmation ? ["--confirm", plan.confirmation] : []),
            ),
          );
          const last = deaf.sent(ddl).at(-1)!;
          expect(deaf.sent(ddl).length, last.sql).toBeGreaterThan(before);
          expect(last.outcome).toBe("lost");
          // Only the query log proves how DROP VIEW ended.
          if (/DROP VIEW/.test(last.sql))
            yield* command("SYSTEM FLUSH LOGS query_log");
          yield* lossy("migrate", "resolve", last.queryId!);
        }
        // Clickbox sent each statement once and never repeated one.
        const flat = (sql: string) => sql.trim().replace(/;$/, "");
        expect(deaf.sent(ddl).map((r) => flat(r.sql))).toEqual(
          evolved.sql.map(flat),
        );
        yield* p.clean;

        // Old rows survived, and new ones use the new definitions.
        yield* p.bet(5000, 500);
        const old = bets(0, 2000);
        const recent = bets(5000, 500);
        const all = [...old, ...recent];
        const real = "player < 20";
        expect(
          yield* rows(
            `SELECT toString(count()) AS n, toString(sum(seat)) AS seats, toString(sum(twice)) AS twice, any(dealer) AS dealer, toString(any(\`ord²\`['🎲'].b)) AS odd FROM bets WHERE ${real}`,
          ),
        ).toEqual([
          {
            n: String(all.length),
            seats: String(all.reduce((n, b) => n + b.seat, 0)),
            twice: String(2n * sum(all.map((b) => b.id))),
            dealer: "R2-D2",
            odd: "[NULL,1.5]",
          },
        ]);
        expect(
          yield* rows(
            "SELECT toString(id) AS id, toString(twice) AS twice, `select`, toString(stake) AS stake FROM bets WHERE player = 4294967295 ORDER BY bets.id",
          ),
        ).toMatchObject([
          { id: "18446744073709551614", twice: "18446744073709551612" },
          {
            id: "18446744073709551615",
            twice: "18446744073709551614",
            select: "'; DROP TABLE bets; -- 🎲\0\n\\",
            stake: "9".repeat(56) + "." + "9".repeat(20),
          },
        ]);
        const inRange = "day BETWEEN '2024-02-28' AND '2025-01-01'";
        expect(
          yield* rows(
            `SELECT day, toString(sum(bets)) AS bets FROM days WHERE ${inRange} GROUP BY day ORDER BY day`,
          ),
        ).toEqual(perDay(all));
        expect(
          yield* rows(
            `SELECT toString(sum(\`sum(stake)\`)) AS total FROM days WHERE ${inRange}`,
          ),
        ).toEqual([{ total: decimal(sum(recent.map((b) => b.stake))) }]);
        expect(
          yield* rows(
            "SELECT month, toString(uniqExactMerge(players)) AS players, toString(sum(bets)) AS bets FROM months WHERE month BETWEEN '2024-01-01' AND '2025-01-01' GROUP BY month ORDER BY month",
          ),
        ).toEqual(
          [
            ...groupBy(
              all,
              (b) =>
                new Date(b.second * 1000).toISOString().slice(0, 7) + "-01",
            ),
          ].map(([month, own]) => ({
            month,
            players: String(new Set(own.map((b) => b.player)).size),
            bets: String(own.length),
          })),
        );

        // A later version of player 19 deletes the richest one.
        yield* command("INSERT INTO players VALUES (19, NULL, 'gone', 2, 1)");
        yield* command("SYSTEM REFRESH VIEW leaders_mv");
        yield* command("SYSTEM WAIT VIEW leaders_mv");
        const ranked = [...groupBy(all, (b) => b.player)]
          .filter(([player]) => player !== 19)
          .map(([player, own]) => ({
            player,
            name: players[player]!.name,
            total: sum(own.map((b) => b.stake)),
            bets: String(own.length),
            words: ["from"],
          }))
          .sort((a, b) => (a.total < b.total ? 1 : -1));
        expect(
          yield* rows(
            "SELECT player, `naïve 🎲 name` AS name, toString(total) AS total, toString(length(run)) AS bets, words FROM leaders ORDER BY place",
          ),
        ).toEqual(
          ranked
            .slice(0, 10)
            .map((r) => ({ ...r, total: decimal(r.total).replace(/0+$/, "") })),
        );
        // The refresh gave the table a new UUID, which is not drift.
        yield* p.clean;
      }),
    120_000,
  );
});
