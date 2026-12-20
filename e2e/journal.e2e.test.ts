import { join } from "node:path";
import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { cli, run } from "./fixtures.ts";
import { baseUrl, connect, fixtureWith, serverTests } from "./server.ts";

// The shared clickbox.migrations table may predate the current layout. Assert
// the journal columns only on a journal this test creates.
const fixtureUsers =
  !process.env.CLICKBOX_E2E_URL ||
  process.env.CLICKBOX_E2E_FIXTURE_USERS === "1";

serverTests("Migration journal", (it) => {
  it.effect("records timing and identity on a journal Clickbox creates", () =>
    Effect.gen(function* () {
      // Use the server clock, which also fills recorded_at.
      const admin = yield* connect(baseUrl());
      const serverNow = Effect.tryPromise(async () => {
        const result = await admin.query({
          query: "SELECT toUnixTimestamp64Milli(now64(3)) AS ms",
          format: "JSONEachRow",
        });
        const [row] = await result.json<{ ms: number | string }>();
        return Number(row!.ms);
      });
      const started = yield* serverNow;
      const { url, dir, exec, fs, rows, journal } = yield* fixtureWith({
        privateJournal: true,
      });
      expect(journal).toMatch(/^clickbox\.j_[0-9a-f]{32}$/);
      const { path } = yield* exec(["migrate", "create", "insert_row"]);
      yield* fs.writeFileString(path, "INSERT INTO events VALUES (1)");
      if (fixtureUsers) {
        const restricted = new URL(url);
        restricted.username = "cb_deployer";
        yield* run(
          ["node", cli, "migrate", "apply", join(dir, "migrations"), "--json"],
          restricted.href,
          /Grant the required permission/,
          dir,
        );
      }
      expect((yield* exec(["migrate", "apply"])).applied).toHaveLength(1);
      expect(yield* rows("SELECT id FROM events")).toEqual([{ id: 1 }]);
      const finished = yield* serverNow;
      const events = (yield* rows(
        "SELECT phase, duration_ms IS NULL AS no_duration, query_id = attempt AS same_id, checksum_version, toUnixTimestamp64Milli(recorded_at) AS recorded FROM " +
          journal +
          " WHERE database_name=currentDatabase() ORDER BY recorded_at",
      )) as ReadonlyArray<{
        phase: string;
        no_duration: number;
        same_id: number;
        checksum_version: number;
        recorded: number | string;
      }>;
      // The fixture's initial migration and the CLI apply each record a pair.
      const count = (phase: string) =>
        events.filter((event) => event.phase === phase).length;
      expect(count("succeeded")).toBe(2);
      expect(count("failed")).toBe(fixtureUsers ? 1 : 0);
      expect(count("started")).toBe(fixtureUsers ? 3 : 2);
      for (const event of events) {
        const terminal = event.phase !== "started";
        expect(event).toMatchObject({
          no_duration: terminal ? 0 : 1,
          same_id: 1,
          checksum_version: 1,
        });
        const recorded = Number(event.recorded);
        expect(recorded).toBeGreaterThanOrEqual(started);
        expect(recorded).toBeLessThanOrEqual(finished);
      }
    }),
  );
});
