# Coding agents

Let a coding agent check queries and prepare migrations, and keep the decision to change a database with a person. An agent with a shell can use the `clickbox` CLI directly, so there is no server to run.

## Install the skill

The skill tells an agent which command fits a task and when to stop. It follows the Agent Skills format, and the installer puts it where your agent looks for skills.

```sh
npm install -D clickbox-cli
npx skills add KaiSpencer/clickbox --skill clickbox
```

Commit the installed files so everyone on the project gets them. A skill is advice. An agent can ignore it, so use database permissions for anything that must not happen.

> [!WARNING]
> The CLI imports your project's config and runs its SQL in native libraries. Benchmark files run as code. Let an agent use it only in projects you trust.

## Limit what the agent can change

Give the agent its own database account that can plan but cannot apply. Run this as an administrator, with your database in place of `my_database`.

```sql
CREATE USER clickbox_planner IDENTIFIED BY 'choose-a-password';
GRANT SHOW TABLES, SHOW COLUMNS ON my_database.* TO clickbox_planner;
GRANT SELECT ON clickbox.migrations TO clickbox_planner;
GRANT SELECT(name) ON system.merge_tree_settings TO clickbox_planner;
```

The third line covers the [journal](migrations.md#project-layout), and works before the first `apply` creates it. The last line lets `migrate plan` check that the server knows your table settings. Some projects need a different or extra grant.

| Project | Grant `SELECT` on |
| --- | --- |
| Has [backfills](backfills.md) | `clickbox.backfills` as well. Without it, `migrate plan` fails when a migration waits for a backfill. |
| Sets `journal` in its [configuration](configuration.md#project-configuration) | That table instead of `clickbox.migrations`, and the same name ending in `_backfills` if it has backfills |
| Uses the older numbered files and has never had a `migrations/.clickbox.json` | `my_database._clickbox_migrations` instead of `clickbox.migrations` |
| Uses a [`Replicated` database](migration-reference.md#replicated-databases) on your own servers | `system.database_replicas`. Without it, `migrate plan` still works, but warns that it could not count the replicas. With [replicated tables](migration-reference.md#replicated-tables), also `system.clusters` and `system.replicas`. `migrate plan` then warns that this account cannot apply an `ALTER`, which is right: do not give it `system.zookeeper`, because that shows everything in Keeper. |
| Creates a materialized view with a `DEFINER` | `system.users`, limited to the name column: `GRANT SELECT(name) ON system.users` |

| Command | With this account |
| --- | --- |
| `migrate plan`, `migrate status`, `schema diff` | Work. `migrate plan` stops while a [rebuild](rebuilds.md) waits to copy its rows, because it checks the grants that the copy needs. Run it with the account that deploys then. |
| `check --offline`, `ci`, `migrate check`, `migrate generate`, `bench` | Work, and do not connect to your database |
| `check --live`, `check --source desired --compare live` | Fail for queries that read your tables, because describing them needs `SELECT` |
| `migrate apply` | Refused by ClickHouse |
| Reading or inserting rows in your tables | Refused by ClickHouse |

The account can read table definitions, including column defaults and comments. It can also read the journal, which lists migration names and times for every project that shares it.

Check that the account cannot read the query log, which can hold values from other people's queries. This should fail with `ACCESS_DENIED`.

```sql
SELECT count() FROM system.query_log;
```

Set the agent's `CLICKBOX_URL` to this account. Keep the URL of the account that applies migrations out of the agent's environment and out of any file it can read, including `.env`.

Tell the agent to use `check --offline`, as the skill does. A plain `check` connects to `CLICKBOX_URL` if your `tsconfig.json` sets the mapper's `source` to `live`.

## Review and apply

1. The agent edits `schema/` and the queries, generates the migration and opens a pull request.
2. You review the whole change, not only the SQL. `clickbox.config.ts`, `package.json` and CI files can run code that reads your credentials when you or CI run a command on that branch.
3. You run `migrate plan` with the account that will apply, and read its warnings. It may see dependencies in other databases that the agent's account cannot.
4. You run `migrate apply` with that account, or a protected CI job does.

```sh
npx clickbox migrate plan
npx clickbox migrate apply --confirm <token>
```

`migrate plan` prints the token. With it, `apply` runs [only the plan you reviewed](migrations.md#apply-only-the-plan-you-reviewed) and refuses if the SQL or the target has changed. [Destructive changes](migrations.md#confirm-destructive-changes) always need it. A token from the agent's plan works for your account while the SQL and the target stay the same.

> [!IMPORTANT]
> `--confirm` does not prove that a person reviewed the plan. Anyone who can run `migrate plan` can read the token and pass it on, including an agent. Changes that are not destructive or sensitive also apply without a token. The account's permissions are what stop an agent from changing the database.

If the job runs in CI, protect it so the agent cannot start it or change it without your approval. Give it the token from the plan you reviewed. Otherwise it applies whatever is pending when it runs, unless that needs approval.

Approval prompts in your agent's own settings are a useful extra. Many match the text of a command, so a script that runs the same command can get past them.

## Keep output small and private

- **Use text output.** `--json` on a schema comparison includes every query, even the unchanged ones. Text lists only what changed.
- **Check before sharing a plan.** `migrate plan` prints the pending SQL, including any rows a migration inserts.
- **Don't repeat a command with an unknown outcome.** If an agent stops `migrate apply` part way, a statement may still be running. Follow [recovery](recovery.md).
