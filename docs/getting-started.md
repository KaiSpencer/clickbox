# Check your first ClickHouse query

Use Node 24+ and npm. Keep `clickbox` and `clickbox-cli` at the same version. The CLI includes the TypeScript mapper, SQL loader and Rolldown plugin.

<!-- server-range -->

## ClickHouse compatibility

Clickbox supports ClickHouse Server 26.3 through 26.12. We aim to cover the current and previous LTS releases and newer stable releases. Use the latest patch of a maintained release.

Other versions may work. Live CLI checks and migration commands warn outside this range and continue. Offline inference uses an embedded engine, so check your queries against your server with `npx clickbox check --live` when upgrading.

**Need another version?** [Open an issue](https://github.com/KaiSpencer/clickbox/issues/new) with your ClickHouse version and we'll check compatibility and look into extending support.
<!-- /server-range -->

## Check an existing database

Save an application query under `queries/`. For example, if your database has an events table, save this as `queries/events.sql`.

```sql
SELECT id, name
FROM events
WHERE workspace_id = {workspaceId:UInt64}
```

Set `CLICKBOX_URL` in your shell or secret manager to the HTTP URL of the database. Prefer a read-only account. Run inside a trusted project because the CLI can load local configuration.

```sh
npm install -D clickbox-cli
npx clickbox check --live queries
```

You can keep your existing migration tool. Explicit paths work without a mapper or tsconfig. Use `--json` in CI. For a one-off check use `npx --package=clickbox-cli clickbox check --live queries`. For a global command use `npm install -g clickbox-cli`.

## Import SQL from TypeScript

```sh
npm install clickbox @clickhouse/client@1.26.0
npm install -D clickbox-cli tsrs@7.1.0 @types/node@24
npx clickbox init --dry-run
npx clickbox init
```

Run setup in the package that imports SQL. It only edits tsconfig.json. Existing include lists stay intact. Add `queries/**/*.sql` and `commands/**/*.sql` where appropriate. For inherited configs, project references or conflicting mappers, edit the application config manually. Preserve inherited entries when adding this mapper.

```json
{
  "contentMappers": [
    { "package": "clickbox-cli", "extensions": [".sql"] }
  ]
}
```

Only enable external code in a trusted workspace. The compiler starts the mapper, which uses the live database when `CLICKBOX_URL` is set and local migrations otherwise.

## Promise client

Use ESM (`"type": "module"` in package.json). Save this as `app.ts`.

```ts
import { createClient } from "@clickhouse/client";
import events from "./queries/events.sql";

const client = createClient({ url: process.env.CLICKBOX_URL! });
try {
  console.log(await events.run(client, { workspaceId: 42n }));
} finally {
  await client.close();
}
```

```sh
npx tsrs --noEmit --runExternalCode
node --import clickbox-cli/register app.ts
```

## Effect client

The Promise API works without Effect. The optional adapter ships in the same tarball. To use it, run `npm install effect@^4.2.1`. Import `ClickHouse` from `clickbox/effect` and `Effect` from `effect`. Replace the query inside the same try block with the following.

```ts
const program = Effect.gen(function* () {
  const db = yield* ClickHouse;
  return yield* db.query(events, { workspaceId: 42n });
});
console.log(await Effect.runPromise(program.pipe(Effect.provide(ClickHouse.layer(client)))));
```

## Deploy without the mapper

Install `npm install -D rolldown@1.5.1`. Save this as `build.mjs` and run `node build.mjs` before pruning development dependencies. Run the result with `node dist/app.mjs`. Direct SQL loading requires the mapper at execution time.

```js
import { build } from "rolldown";
import { sqlPlugin } from "clickbox-cli/plugin";
await build({
  input: "app.ts",
  platform: "node",
  plugins: [sqlPlugin],
  external: ["clickbox", "@clickhouse/client", "effect", "clickbox/effect"],
  output: { dir: "dist", entryFileNames: "app.mjs", format: "esm" },
});
```

## Work offline

Already have a schema export? Use [a standalone snapshot](native-sql.md#use-an-existing-schema-offline) with `CLICKBOX_SCHEMA=schema.sql npx clickbox check --offline queries`.

Use `npx clickbox check --offline queries` with a replayable migration directory. Offline is the CLI default. For tables managed elsewhere, [pull selected external definitions](migrations.md#ownership-drift-and-recovery) with `npx clickbox schema pull --external --table events` and review the exported SQL. Pass a migration directory explicitly if the project has a tsconfig without a mapper. Keep secrets out of committed DDL.

To manage migrations with Clickbox, review [adoption and its limits](migrations.md#adopt-an-existing-database). Exporting a baseline writes local files. The separate `npx clickbox migrate adopt --apply` command records verified state on the database. Neither step runs during TypeScript setup.

Offline analysis uses chDB's native optional packages. CI tests package installation on Ubuntu arm64. Keep npm optional dependencies enabled. Windows and musl offline support are unverified.
