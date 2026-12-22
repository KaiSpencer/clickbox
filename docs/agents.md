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
```

The second grant covers the [journal](migrations.md#project-layout), and works before the first `apply` creates it. If you set a different `journal` in [configuration](configuration.md#project-configuration), use that name.

| Command | With this account |
| --- | --- |
| `migrate plan`, `migrate status`, `schema diff` | Work |
| `check`, `migrate check`, `migrate generate`, `bench` | Work, and need no database account |
| `check --live`, `check --source desired --compare live` | Fail, because describing a query needs `SELECT` on its tables |
| `migrate apply` | Refused by ClickHouse |
| Reading or inserting rows | Refused by ClickHouse |

The account can read table definitions, including column defaults and comments. Some plans need more access and say so. For example, a materialized view with a `DEFINER` needs `SELECT` on `system.users`.

Check that the account cannot read the query log, which can hold values from other people's queries. This should fail with `ACCESS_DENIED`.

```sql
SELECT count() FROM system.query_log;
```

Set the agent's `CLICKBOX_URL` to this account. Keep the URL of the account that applies migrations out of the agent's environment and out of any file it can read, including `.env`.

## Review and apply

1. The agent edits `schema/` and the queries, generates the migration and opens a pull request.
2. You review the SQL and the output of `migrate plan`, including its warnings.
3. You run `migrate apply` with your own account, or a protected CI job does.

```sh
npx clickbox migrate plan
npx clickbox migrate apply
```

[Destructive changes](migrations.md#confirm-destructive-changes) also need `--confirm <token>`. A token from the agent's plan works for your account while the SQL and the target stay the same.

> [!IMPORTANT]
> `--confirm` does not prove that a person reviewed the plan. Anyone who can run `migrate plan` can read the token and pass it on, including an agent. Changes that are not destructive or sensitive need no token at all. The account's permissions are what stop an agent from changing the database.

If the job runs in CI, protect it so the agent cannot start it or change it without your approval.

Approval prompts in your agent's own settings are a useful extra. They match the text of a command, so a script that runs the same command can get past them.

## Keep output small and private

- **Use text output.** `--json` on a schema comparison includes every query, even the unchanged ones. Text lists only what changed.
- **Check before sharing a plan.** `migrate plan` prints the pending SQL, including any rows a migration inserts.
- **Don't repeat a command with an unknown outcome.** If an agent stops `migrate apply` part way, a statement may still be running. Follow [recovery](recovery.md).
