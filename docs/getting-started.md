# Quickstart

Check a ClickHouse query from the command line, then import it into TypeScript with inferred parameter and row types. You need Node.js 24 or later and npm.

<!-- server-range -->

## ClickHouse compatibility

Clickbox supports ClickHouse Server 26.3 through 26.12. We aim to cover the current and previous LTS releases and newer stable releases. Use the latest patch of a maintained release.

Other versions may work. Live CLI checks and migration commands warn outside this range and continue. Offline inference uses an embedded engine, so check your queries against your server with `npx clickbox check --live` when upgrading.

**Need another version?** [Open an issue](https://github.com/KaiSpencer/clickbox/issues/new) with your ClickHouse version and we'll check compatibility and look into extending support.
<!-- /server-range -->

## Check a query

Save a query your application runs under `queries/`. For example, if your database has an `events` table, save this as `queries/events.sql`.

```sql
SELECT id, name
FROM events
WHERE workspace_id = {workspaceId:UInt64}
```

Install the CLI and point it at a development database. Clickbox reads metadata to work out the types. It never runs your query.

```sh
npm install -D clickbox-cli
export CLICKBOX_URL='http://user:password@localhost:8123/my_database'
npx clickbox check --live queries
```

```text
0 errors, 1 file checked (live)
```

Misspell a column and the check exits with code 1.

```text
queries/events.sql error CB1003 UNKNOWN_IDENTIFIER
1 error, 1 file checked (live)
```

Use a read-only account, and run the CLI only in projects you trust because it can load local configuration.

No database to hand? [Check offline](checks.md#check-offline) against your migrations or a schema export. Clickbox works alongside your existing migration tool, so you can adopt it one query at a time.

## Import the query from TypeScript

Install the runtime, the official ClickHouse client and the TypeScript 7.1 compiler. Keep `clickbox` and `clickbox-cli` on the same version.

```sh
npm install clickbox @clickhouse/client@1.26.0
npm install -D clickbox-cli tsrs@7.1.0 @types/node@24
npx clickbox init
```

`init` adds the Clickbox content mapper to `tsconfig.json`, or creates the file if you have none. Preview the change first with `npx clickbox init --dry-run`. See [typed SQL imports](imports.md) if your config extends another file or uses project references.

Use ESM (`"type": "module"` in `package.json`) and save this as `app.ts`. For the Effect version, also run `npm install effect@^4.2.1`.

```ts Promise
import { createClient } from "@clickhouse/client";
import events from "./queries/events.sql";

const client = createClient({ url: process.env.CLICKBOX_URL! });
try {
  // rows: Array<{ id: bigint; name: string }>
  const rows = await events.run(client, { workspaceId: 42n });
  console.log(rows);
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
  console.log(rows);
} finally {
  await client.close();
}
```

Type check and run it.

```sh
npx tsrs --noEmit --runExternalCode
node --import clickbox-cli/register app.ts
```

`workspaceId` must be a `bigint` because the query declares it as `UInt64`. Rename `name` in the SQL and the type check flags every caller that still reads `row.name`.

## Next steps

- [Typed SQL imports](imports.md) explains the compiler setup and how to bundle for production.
- [Promise and Effect clients](clients.md) covers streaming, cancellation and errors.
- [Query checks](checks.md) shows how to run the same checks in CI without a database.
- [Migrations](migrations.md) manages your schema in native ClickHouse SQL.
