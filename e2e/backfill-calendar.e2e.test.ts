import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { cli, run } from "./fixtures.ts";
import { proxy } from "./proxy.ts";
import { fixtureWith, serverTests } from "./server.ts";

serverTests("Calendar backfills", (it) => {
  it.effect(
    "uses UTC epoch bounds on a daily DateTime partition and gates migration completion",
    () =>
      Effect.gen(function* () {
        const { exec, file, command, rows, addMigration } = yield* fixtureWith({
          privateJournal: true,
        });
        yield* file(
          "schema/times.sql",
          "CREATE TABLE times (ts DateTime('UTC')) ENGINE=MergeTree PARTITION BY toDate(ts) ORDER BY ts",
        );
        yield* exec(["migrate", "generate", "times"]);
        yield* exec(["migrate", "apply"]);
        yield* command(
          "INSERT INTO times VALUES ('2024-02-29 22:59:59'),('2024-02-29 23:00:00'),('2024-03-01 00:00:00'),('2024-03-01 01:00:00')",
        );
        yield* file(
          "schema/time_counts.sql",
          "CREATE TABLE totals (ts DateTime('UTC'),n UInt64) ENGINE=MergeTree ORDER BY ts; CREATE MATERIALIZED VIEW counts TO totals AS SELECT ts, count() AS n FROM times GROUP BY ts",
        );
        yield* exec(["migrate", "generate", "counts"]);
        yield* exec(["migrate", "apply"]);
        yield* exec([
          "backfill",
          "create",
          "hours",
          "--view",
          "counts",
          "--from",
          "2024-03-01T01:00:00+02:00",
          "--to",
          "2024-03-01T01:00:00Z",
          "--strategy",
          "partition",
        ]);
        const finish = yield* addMigration(
          "finish",
          "CREATE TABLE finished (id UInt32) ENGINE=Memory",
        );
        yield* file(
          "migrations/" + finish + "/requires.json",
          JSON.stringify({ backfill: "hours" }),
        );
        expect(
          (yield* exec([
            "backfill",
            "run",
            "hours",
            "--ingestion-paused",
            "--batches",
            "1",
          ])).completed,
        ).toBe(1);
        expect((yield* exec(["migrate", "plan"])).blocker.job).toBe("hours");
        expect(
          (yield* exec(["backfill", "resume", "hours", "--ingestion-paused"]))
            .state,
        ).toBe("verified");
        yield* exec(["migrate", "apply"]);
        expect(yield* rows("SELECT ts FROM totals ORDER BY ts")).toEqual([
          { ts: "2024-02-29 23:00:00" },
          { ts: "2024-03-01 00:00:00" },
        ]);
      }),
  );
  it.effect(
    "plans clipped monthly partitions, verifies empty months, resumes and accepts new inserts",
    () =>
      Effect.gen(function* () {
        const { exec, file, command, rows, dir, url, migrations, backfills } =
          yield* fixtureWith({
            privateJournal: true,
          });
        yield* file(
          "schema/history.sql",
          "CREATE TABLE history (day Date) ENGINE=MergeTree PARTITION BY toYYYYMM(day) ORDER BY day",
        );
        yield* exec(["migrate", "generate", "history"]);
        yield* exec(["migrate", "apply"]);
        yield* command(
          "INSERT INTO history VALUES ('2024-01-01'),('2024-01-31'),('2024-01-31'),('2024-03-01'),('2024-04-01')",
        );
        yield* file(
          "schema/counts.sql",
          "CREATE TABLE totals (day Date,n UInt64) ENGINE=MergeTree ORDER BY day; CREATE MATERIALIZED VIEW counts TO totals AS SELECT day, count() AS n FROM history GROUP BY day",
        );
        yield* exec(["migrate", "generate", "counts"]);
        yield* exec(["migrate", "apply"]);
        yield* exec([
          "backfill",
          "create",
          "daily",
          "--view",
          "counts",
          "--from",
          "2024-01-15",
          "--to",
          "2024-04-01",
          "--strategy",
          "partition",
          "--concurrency",
          "2",
        ]);
        const plan = yield* exec(["backfill", "plan", "daily"]);
        expect(plan.total).toBe(3);
        expect(plan.estimates?.rows).toBe("4");
        expect(plan.batches[0].from).toBe("2024-01-15");
        const restricted = yield* proxy(url, {
          rules: [
            {
              match: /FROM system\.parts /,
              fault: { status: 403, body: "Denied" },
            },
          ],
        });
        const output = yield* run(
          ["node", cli, "backfill", "plan", "daily", migrations, "--json"],
          restricted.url,
          undefined,
          dir,
        );
        expect(output && JSON.parse(output.stdout)).toMatchObject({
          estimates: null,
          batches: plan.batches,
        });
        expect(
          restricted.requests.filter((r) =>
            /^(CREATE|INSERT|ALTER)|FROM (history|totals)\b/i.test(r.sql),
          ),
        ).toHaveLength(0);
        expect(yield* rows("EXISTS TABLE " + backfills)).toEqual([
          { result: 0 },
        ]);
        yield* exec(
          [
            "backfill",
            "run",
            "daily",
            "--ingestion-paused",
            "--concurrency",
            "3",
          ],
          /concurrency/,
        );
        const first = yield* exec([
          "backfill",
          "run",
          "daily",
          "--ingestion-paused",
          "--batches",
          "1",
        ]);
        expect(first.completed).toBe(1);
        yield* exec(["backfill", "pause", "daily"]);
        yield* exec(
          ["backfill", "run", "daily", "--ingestion-paused"],
          /Pause requested/,
        );
        const end = yield* exec([
          "backfill",
          "resume",
          "daily",
          "--ingestion-paused",
        ]);
        expect(end.state).toBe("verified");
        expect((yield* exec(["backfill", "status", "daily"])).completed).toBe(
          3,
        );
        yield* command(
          "INSERT INTO history VALUES ('2024-04-02'),('2024-04-02')",
        );
        expect(
          yield* rows("SELECT day,toUInt32(n) AS n FROM totals ORDER BY day"),
        ).toEqual(
          yield* rows(
            "SELECT day,toUInt32(count()) AS n FROM history WHERE day >= '2024-01-15' AND day != '2024-04-01' GROUP BY day ORDER BY day",
          ),
        );
      }),
  );
});
