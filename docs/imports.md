# Typed SQL imports

Import a `.sql` file and Clickbox infers its parameter and row types from your ClickHouse schema. There is no code generation step and nothing extra to commit. The SQL file stays the source of truth.

```sql Run
-- queries/get-stats.sql
SELECT name, count() AS total
FROM events
WHERE workspace_id = {workspaceId:UInt64}
GROUP BY name
ORDER BY name
```

```ts Promise
import getStats from "./queries/get-stats.sql";

// rows: Array<{ name: string; total: bigint }>
const rows = await getStats.run(client, { workspaceId: 7n });
```

```ts Effect
import { ClickHouse } from "clickbox/effect";
import { Effect } from "effect";
import getStats from "./queries/get-stats.sql";

const program = Effect.gen(function* () {
  const db = yield* ClickHouse;
  return yield* db.query(getStats, { workspaceId: 7n });
});

const rows = await Effect.runPromise(
  program.pipe(Effect.provide(ClickHouse.layer(client))),
);
```

Rename `total` in the SQL and TypeScript flags every caller that still reads the old property. Misspell a column and the error points at the SQL file.

## Install

Use Node.js 24 or later with ESM (`"type": "module"` in `package.json`). Keep `clickbox` and `clickbox-cli` on the same version.

```sh
npm install clickbox @clickhouse/client@1.26.0
npm install -D clickbox-cli tsrs@7.1.0 @types/node@24
```

| Package | Role |
| --- | --- |
| `clickbox` | Runtime that binds parameters and decodes rows. `@clickhouse/client` is a peer dependency (`^1.26.0`), so Clickbox uses your application's copy. |
| `clickbox-cli` | Development tooling: the TypeScript content mapper, the Node loader, the Rolldown plugin and the `clickbox` command. |
| `tsrs` | The TypeScript 7.1 compiler, which runs content mappers. |

## Configure TypeScript

Run `init` in the package that imports SQL. Preview the change first.

```sh
npx clickbox init --dry-run
npx clickbox init
```

A content mapper is a small program that TypeScript 7.1 runs to turn another file type into types. Clickbox provides one for `.sql` files.

`init` only edits `tsconfig.json`, or creates one if the package has none. It adds this entry and leaves an existing `include` list alone.

```json
{
  "contentMappers": [
    { "package": "clickbox-cli", "extensions": [".sql"] }
  ]
}
```

If your `include` list is explicit, add `queries/**/*.sql` and `commands/**/*.sql`, or wherever your SQL lives. `init` stops without writing when the config extends another file, uses project references or already maps `.sql` files. In those cases add the entry by hand and keep any inherited mappers.

Type check with external code enabled so the compiler can start the mapper.

```sh
npx tsrs --noEmit --runExternalCode
```

> [!WARNING]
> Only enable external code in a workspace you trust. The mapper runs as a separate process, replays your local migrations in embedded chDB and, when `CLICKBOX_URL` is set, connects to that database.

## Where the types come from

The mapper needs a schema to describe your queries against. It picks one in this order.

1. The `source` option on the mapper entry, if you set one. See [preview saved schema changes](editor.md#preview-saved-schema-changes).
2. The database in `CLICKBOX_URL`, if the variable is set. Use a restricted development account.
3. The schema export named by `CLICKBOX_SCHEMA`. See [check against a schema export](checks.md#check-against-a-schema-export).
4. Your `migrations/` directory, replayed in embedded chDB. No server or credentials are needed.

[Native SQL analysis](native-sql.md) explains what the analyzer supports and how to supply sample values for dynamic queries.

## What an import gives you

A `.sql` file holds one statement. The default export depends on the statement, and each file also exports its types.

| Statement | Default export | Type exports |
| --- | --- | --- |
| `SELECT` | A query with `run()` and `stream()` | `Params`, `Row` |
| `INSERT … SELECT` with typed parameters | A command with `execute()` | `Params` |
| `INSERT … FORMAT RowBinaryWithNamesAndTypes` | A bulk insert with `insert()` | `Row` |

```ts
import getStats, { type Params, type Row } from "./queries/get-stats.sql";
```

Give computed columns an alias, such as `count() AS total`, so the property name is stable. ClickHouse can otherwise normalize the name, for example `COUNT(*)` becomes `count()`. See [ClickHouse types](types.md) for how each SQL type maps to TypeScript, and [inserts](inserts.md) for the two write forms.

## Run with Node

TypeScript's virtual module only exists at type-check time. At runtime, register the Clickbox loader so Node can import `.sql` files directly.

```sh
node --import clickbox-cli/register app.ts
```

The loader reads parameter types from the SQL alone. It needs no database connection, credentials or prior type check.

## Bundle for production

Bundle SQL into your application so production needs neither the loader nor `clickbox-cli`. Install Rolldown with `npm install -D rolldown@1.5.1` and save this as `build.mjs`.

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

Run `node build.mjs` before pruning development dependencies, then start the result with `node dist/app.mjs`. The bundle needs only `clickbox` and `@clickhouse/client` at runtime.

## Limits

- Type checking uses your development schema. At runtime Clickbox decodes whatever the target database returns, so a deployed schema that differs from the one you checked can produce different values. Run [query checks](checks.md) against the intended schema in CI, and add a [result contract](native-sql.md#catch-schema-drift) where a mismatch must fail loudly.
- The mapper refreshes when you save a SQL file or a migration. Restart the TypeScript server after adding migration files or changing a remote schema.
- Offline analysis uses chDB's native binary, which npm installs as an optional dependency. Keep optional dependencies enabled. Linux and macOS are supported. Windows and musl-based distributions such as Alpine are untested, so use a live connection there.
