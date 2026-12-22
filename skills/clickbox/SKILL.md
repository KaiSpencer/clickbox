---
name: clickbox
description: Check ClickHouse queries, preview what a schema change breaks and prepare migrations with the Clickbox CLI. Use in a project that has clickbox-cli installed when editing .sql queries, schema/ or migrations/, or when comparing query speed.
---

# Clickbox

Run `npx clickbox` from the project root and read its text output. `--json` on a comparison lists every query, including unchanged ones, and can be hundreds of kilobytes.

- After editing a query, run `npx clickbox check`. It works offline and never runs the query. [Query checks](https://clickbox.dev/docs/checks)
- To compare query speed, run `npx clickbox bench --compare main`. It needs Docker and uses sample data. [Benchmarks](https://clickbox.dev/docs/benchmarks)

## Change the schema

1. Edit the `CREATE` statement in `schema/`. Never edit a migration that already exists.
2. Run `npx clickbox check --source desired --compare history`. It lists the queries that change or break. Fix those that the change breaks.
3. Run `npx clickbox migrate generate <name> --preview`, then again without `--preview`.
4. Run `npx clickbox migrate check` and `npx clickbox check`.

If `generate` refuses, its message names a flag. `--rename`, `--allow-destructive`, `--allow-rewrite` and similar flags decide what happens to stored data. Use one only when the user's request already settles that. Otherwise ask. [Changes that need a decision](https://clickbox.dev/docs/migrations#changes-that-need-a-decision)

## Stop before the database

- Do not run `migrate apply`, `schema push`, `schema restore` or `backfill run`, or pass `--confirm`, unless the user asks for that command on that database. The token from `migrate plan` does not mean a person has reviewed the plan.
- Use only the `CLICKBOX_URL` that is already set. Do not load one from `.env` or another file, because it may belong to an account that can write.
- If it is set, run `npx clickbox migrate plan`, which only reads. Give the user the SQL, every warning and the token if there is one. If it is not set, say that whoever applies the migration should run `plan` first.
- Plans can contain rows that a migration inserts. Do not post them publicly.
- If a command reports an unknown outcome, do not run it again. [Recovery](https://clickbox.dev/docs/recovery)
