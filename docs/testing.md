# Testing materialized views

Use your usual test runner with a real ClickHouse server. Each call to `server.database()` creates an empty database and prepares its schema. Two tests can use the same table names without sharing rows.

Install [Clickbox and the official client](getting-started.md) and start Docker. The examples use Node.js 24 or later. The standalone example needs neither Effect nor the CLI.

## Reuse a test server

Pass the URL of a disposable server to share a Compose service or a CI container across suites. Your account needs permission to create and drop databases.

```ts
import { createTestServer } from "clickbox/testing"

await using server = await createTestServer({ url: process.env.TEST_CLICKHOUSE_URL! })
await using db = await server.database({ schema: [] })
```

Effect suites can use `TestServer.layer({ url })` in the same way. Each database gets a unique name. Use `db.url` for child processes that need the same database and connection settings. It can contain credentials, so keep it out of logs. Closing a borrowed server handle drops the databases it created and closes its clients. The server and the original database remain yours.

## Compare insert batches

An incremental view runs on each inserted block. A view that writes an average per block can give a different answer when you split one insert into two. Test with uneven batches that repeat a grouping key.

```ts
import { test } from "node:test"
import { insert, query } from "clickbox"
import { createTestServer, assertEquivalent } from "clickbox/testing"

const schema = [
  "CREATE TABLE events (country String) ENGINE = Memory",
  "CREATE TABLE totals (country String, n UInt64) ENGINE = Memory",
  `CREATE MATERIALIZED VIEW counts TO totals AS
   SELECT country, count() AS n FROM events GROUP BY country`,
]
const events = insert("events", ["country"])
const counts = query(
  "SELECT country, sum(n) AS total FROM totals GROUP BY country",
  {},
)

test("counts survive split inserts", async () => {
  await using server = await createTestServer()
  await using single = await server.database({ schema })
  await using split = await server.database({ schema })
  const first = [{ country: "GB" }, { country: "US" }]
  const second = [{ country: "GB" }]

  await single.insert(events, [...first, ...second])
  await split.insert(events, first)
  await split.insert(events, second)

  const actual = await split.query(counts, {})
  assertEquivalent(actual, await single.query(counts, {}), { key: ["country"] })
  assertEquivalent(actual, [
    { country: "GB", total: 2n },
    { country: "US", total: 1n },
  ])
})
```

You can pass [typed SQL imports](imports.md) directly to `db.insert` and `db.query`. Use `db.client` for the official client. Each insert is synchronous. ClickHouse can split large requests internally.

## Replay an upgrade and backfill

Install `clickbox-cli` as a development dependency for managed projects. Pass a migrations directory containing the project ID and migration folders. The default is `./migrations` relative to the working directory. A test takes a private copy of that history and its adjacent `backfills` and `external` directories.

For a project that adds the counts view after the events table, compare an upgrade with a fresh rebuild. Use the migration directory names and [backfill](backfills.md) from your project.

```ts
import { query } from "clickbox"
import { createTestServer, assertEquivalent } from "clickbox/testing"

await using server = await createTestServer()
const counts = query("SELECT country, sum(n) AS total FROM totals GROUP BY country", {})
const history = new URL("./history.sql", import.meta.url)
const recent = new URL("./recent.sql", import.meta.url)
await using upgraded = await server.database({ through: "20261218090000_events" })
await upgraded.seed([history])
await upgraded.migrate("20261218090100_counts")
await upgraded.backfill("counts")
await upgraded.migrate()
await upgraded.seed([recent])

await using fresh = await server.database()
await fresh.seed([history, recent])
assertEquivalent(await upgraded.query(counts, {}), await fresh.query(counts, {}))
```

Each fixture is one native SQL statement, supplied as a string or a file URL. Keep raw fixture files outside your application query glob. A file such as `history.sql` can contain `INSERT INTO events VALUES ('GB'), ('US')`.

Migrations run forward through the named directory, inclusive. Without a name they run through the latest migration.

The helper plans and confirms changes in the disposable database only.

If a later migration requires a verified job, stop before that gate on **both** paths, run the job on an empty destination, then continue. On the fresh path do this before seeding, provided the job can verify an empty source. Run one writer per database and await each operation. The helper asserts paused ingestion while a job runs.

## Compare view definitions

Pass `{ schema: [tables, oldView] }` and `{ schema: [tables, proposedView] }` to two databases, using one statement per entry. Seed both with identical fixtures. For managed revisions, point `migrations` at each checkout's migrations directory instead. Use `external: [createEvents]` to create a local stand-in for an externally managed table before setup. No production connection is needed.

Assert equivalence only where the behaviour should stay the same. For a deliberate change, check the new expected rows directly.

Use `compareResults(actual, expected, options)` for structured `changed`, `missing`, `unexpected` and `duplicateKeys` details. Both helpers compare decoded values and preserve duplicate counts.

Both helpers have options for ordering. A non-unique key falls back to comparing whole rows. Use `{ ordered: true }` instead of a key when the query specifies a total order. For `ORDER BY rank`, use `{ tieKey: "rank" }` to allow permutations only within each consecutive group of equal ranks. JavaScript Maps compare by content, while arrays of ClickHouse Map entries retain order and duplicate keys.

Compare the logical values your application reads. Sum partial counts by key for SummingMergeTree, use matching functions such as `countMerge` for AggregatingMergeTree, and choose `FINAL` explicitly when you need replacement semantics. Use deterministic versions, timestamps and rounding. The helpers never force background merges.

## Effect and Vitest

Install `effect`, `vitest` and `@effect/vitest` for this example. Share one server across the suite. Each database lives in the scope of the test that acquires it.

```ts
import { expect, layer } from "@effect/vitest"
import { Effect } from "effect"
import { ClickHouse } from "clickbox/effect"
import { TestServer } from "clickbox/testing/effect"
import { insert, query } from "clickbox"

const schema = ["CREATE TABLE events (country String) ENGINE = Memory"]
const events = insert("events", ["country"])
const counts = query("SELECT country, count() AS total FROM events GROUP BY country", {})

layer(TestServer.layer())("counts", (it) => {
  it.effect("runs application code", () =>
    Effect.gen(function* () {
      const server = yield* TestServer
      const db = yield* server.database({ schema })
      yield* db.insert(events, [{ country: "GB" }])
      const application = Effect.gen(function* () {
        const client = yield* ClickHouse
        return yield* client.query(counts, {})
      })
      expect(yield* application.pipe(Effect.provide(db.layer))).toEqual([
        { country: "GB", total: 1n },
      ])
    }),
  )
})
```

## Running in CI

Run the same tests on a worker with a local Docker daemon. Allow time for the first image pull. When Clickbox provisions Docker, it uses a pinned image, a random password and a loopback port. It ignores `CLICKBOX_URL`. Use trusted SQL only. Databases share a server and credentials, so qualified names can reach other databases in the same suite.

Use `await using` or call `close()` in a finalizer. Closing the server also closes outstanding databases. After a forced process kill, inspect `docker ps --filter label=clickbox.disposable=true` and remove only the abandoned container with `docker rm -f <id>`.
