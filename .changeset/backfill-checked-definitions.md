---
"clickbox-cli": minor
---

`backfill create` now stores the definitions of the view and its tables in `backfill.json`, as `checked`. `backfill run` and `backfill resume` stop if one of them has changed since, because the job could then copy wrong rows. They also check the view again before they record the job as verified.

Existing jobs have no `checked` and run as before. `backfill plan` says when a job has none.

Upgrade the CLI everywhere before you commit a new job. Version 0.8.0 and earlier refuse such a job with `Invalid version 2 backfill.json`, or run it without the comparison if it has no `version`.
