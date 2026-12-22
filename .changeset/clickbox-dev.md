---
"clickbox-cli": minor
"clickbox": minor
---

Add `clickbox dev`, a local ClickHouse for your project. It runs in Docker, creates the tables in `schema/`, or from your migrations if you have no `schema/`, loads sample rows from `seed/` and applies schema changes when you save them. A change that would lose or rewrite rows is explained and waits for a reset. `clickbox dev -- npm run dev` also starts your application with `CLICKBOX_URL` set to that database. Set `dev: { version }` in `clickbox.config.ts` to choose the ClickHouse release.
