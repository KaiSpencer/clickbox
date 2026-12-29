# Quickstart

Check a ClickHouse query without a database, then import it into TypeScript with its types worked out for you. You need Node.js 24 or later and npm. See the [supported ClickHouse versions](#clickhouse-compatibility).

## Check a query

In your project, install the CLI and create a migration. A migration is a SQL file that describes your tables, so Clickbox can check queries against them. If your project already has a `tsconfig.json`, run `npx clickbox init` right after the install. The other commands stop until that file has the Clickbox entry. If its `include` is a list, also add `queries/**/*.sql` to it. If `init` stops, [add the entry by hand](imports.md#configure-typescript).

```sh
npm install -D clickbox-cli
npx clickbox migrate create events
```

Open the new `migration.sql` under `migrations/` and add a table.

```sql
CREATE TABLE events (
  id UInt64,
  workspace_id UInt64,
  name String
) ENGINE = MergeTree ORDER BY id;
```

Save a query as `queries/events.sql`. `{workspaceId:UInt64}` is a parameter that your code will pass in.

```sql Run
SELECT id, name
FROM events
WHERE workspace_id = {workspaceId:UInt64}
```

Check it.

```sh
npx clickbox check
```

```text
0 errors, 1 file checked (offline)
```

Now misspell `name` as `nmae` and run the check again. It names the broken file and the unknown column, and exits with code 1.

```text
queries/events.sql error CB1003 UNKNOWN_IDENTIFIER nmae
1 error, 1 file checked (offline)
```

Fix the spelling before you continue.

### Check against your own database

Already have a database? You don't need a migration. Set its URL and check your queries against the live schema. Clickbox reads the column names and types without running your query, although ClickHouse can run a [scalar subquery](native-sql.md#what-describing-a-query-reads) in it.

```sh
export CLICKBOX_URL='http://user:password@localhost:8123/my_database'
npx clickbox check --live queries
```

Use a read-only account, and run the CLI only in projects you trust because it can load local configuration. Clickbox works alongside your existing migration tool, so you can adopt it one query at a time.

## Import the query from TypeScript

Install the runtime, the official ClickHouse client and the TypeScript 7.1 compiler. Keep `clickbox` and `clickbox-cli` on the same version.

```sh
npm install clickbox @clickhouse/client@1.26.0
npm install -D clickbox-cli tsrs@7.1.0 @types/node@24
npx clickbox init
```

`init` updates `tsconfig.json` so TypeScript understands `.sql` imports, or creates the file if you have none. Preview the change first with `npx clickbox init --dry-run`. See [typed SQL imports](imports.md#configure-typescript) if your config extends another file or uses project references.

Set `"type": "module"` in `package.json` and save this as `app.ts`. For the Effect version, also run `npm install effect@^4.2.1`.

```ts Promise
import { createClient } from "@clickhouse/client";
import events from "./queries/events.sql";

const client = createClient({ url: process.env.CLICKBOX_URL! });
try {
  // rows: Array<{ id: bigint; name: string }>
  const rows = await events.run(client, { workspaceId: 42n });
  for (const row of rows) console.log(row.name);
} finally {
  await client.close();
}
```

```ts Effect
import { ClickHouse } from "clickbox/effect";
import { Effect } from "effect";
import { createClient } from "@clickhouse/client";
import events from "./queries/events.sql";

const client = createClient({ url: process.env.CLICKBOX_URL! });
try {
  const program = Effect.gen(function* () {
    const db = yield* ClickHouse;
    return yield* db.query(events, { workspaceId: 42n });
  });

  const rows = await Effect.runPromise(
    program.pipe(Effect.provide(ClickHouse.layer(client))),
  );
  for (const row of rows) console.log(row.name);
} finally {
  await client.close();
}
```

Check the types.

```sh
npx tsrs --noEmit --runExternalCode
```

`workspaceId` must be a `bigint` because the query declares it as `UInt64`. Now change `name` to `name AS label` in the SQL and check again. TypeScript flags `row.name`, because the column is now called `label`.

## Run it

With Docker running, let Clickbox start a local ClickHouse, create the table from your migration and run the app against it. This needs `clickbox-cli` 0.10.0 or later.

```sh
npx clickbox dev -- node --import clickbox-cli/register app.ts
```

The table is empty, so the app prints no names. [Add seed data](dev.md#add-seed-data) to change that.

To use your own database instead, set `CLICKBOX_URL` to one that has the `events` table, then start the app.

```sh
export CLICKBOX_URL='http://user:password@localhost:8123/my_database'
node --import clickbox-cli/register app.ts
```

To create the table from your migration in an empty development database, run `npx clickbox migrate apply` first.

## Next steps

- [Local development](dev.md) runs a local ClickHouse with your tables and sample rows.
- [Typed SQL imports](imports.md) explains the compiler setup and how to bundle for production.
- [Promise and Effect clients](clients.md) covers streaming, cancellation and errors.
- [Query checks](checks.md) shows how to run the same checks in CI.
- [Migrations](migrations.md) manages your schema in native ClickHouse SQL.

<!-- server-range -->

## ClickHouse compatibility

Clickbox supports ClickHouse Server 26.3 through 26.12. We aim to cover the current and previous LTS releases and newer stable releases. Use the latest patch of a maintained release.

Other versions may work. Live CLI checks and migration commands warn outside this range and continue. Offline inference uses an embedded engine, so check your queries against your server with `npx clickbox check --live` when upgrading.

**Need another version?** [Open an issue](https://github.com/KaiSpencer/clickbox/issues/new) with your ClickHouse version and we'll check compatibility and look into extending support.
<!-- /server-range -->
