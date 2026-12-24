---
name: clickbox
description: Check ClickHouse queries, preview what a schema change breaks and prepare migrations with the Clickbox CLI. Use in a project that has clickbox-cli installed when editing .sql queries, schema/ or migrations/, or when comparing query speed.
---

# Clickbox

Run `npx clickbox` from the project root and read its text output. `--json` on a comparison lists every query, including unchanged ones, and can be hundreds of kilobytes.

- After editing a query, run `npx clickbox check --offline`. It uses a disposable local database. Without `--offline`, the project's config can point the check at a live one. [Query checks](https://clickbox.dev/docs/checks)
- To compare query speed, run `npx clickbox bench --compare main`. It needs Docker and uses sample data. [Benchmarks](https://clickbox.dev/docs/benchmarks)
- The user may be running `npx clickbox dev`, a local ClickHouse that applies saves in `schema/`, or in `migrations/` without a `schema/`. Do not pass it `--reset` or `--reset-on-change`, and do not run `clickbox dev remove`, unless the user asks. They delete local rows. [Local development](https://clickbox.dev/docs/dev)

## Change the schema

1. Edit the `CREATE` statement in `schema/`. Never edit a migration that already exists.
2. Run `npx clickbox check --source desired --compare history`. It lists the queries that change or break. Fix those that the change breaks.
3. Run `npx clickbox migrate generate <name> --preview`, then again without `--preview`.
4. Run `npx clickbox migrate check` and `npx clickbox check --offline`.
5. Run `npx clickbox ci --base main --skip bench` with the branch the work will merge into. It needs `clickbox-cli` 0.9.0 or later but no database or Docker, and also finds data loss, missing backfills and migrations that a deployed database would refuse. Exit 0 can still list things to review, so give those to the user. [Pull request report](https://clickbox.dev/docs/ci)

If `generate` asks for a flag, check that the choice is yours to make. `--rename`, `--allow-destructive`, `--allow-rewrite` and similar flags decide what happens to stored data. Use one only when the user's request already settles that. Otherwise ask. [Changes that need a decision](https://clickbox.dev/docs/migrations#changes-that-need-a-decision)

## Stop before the database

- Do not run a command that writes to the database or to Clickbox's journal, or pass `--confirm`, unless the user asks for that command on that database. That includes `migrate apply`, `migrate resolve`, `migrate adopt --apply`, `schema push`, every `backfill` command except `create`, `plan` and `status`, and every `rebuild` command except `create` and `status`. The token from `migrate plan` does not mean a person has reviewed the plan.
- Use only the `CLICKBOX_URL` that is already set. Do not load one from `.env` or another file, because it may belong to an account that can write.
- If it is set, run `npx clickbox migrate plan`, which only reads. Give the user the SQL, every warning and the token. With `--confirm <token>`, `migrate apply` runs only that plan. If it is not set, say that whoever applies the migration should run `plan` first.
- Plans can contain rows that a migration inserts. Do not post them publicly.
- If a command reports an unknown outcome, do not run it again. [Recovery](https://clickbox.dev/docs/recovery)
