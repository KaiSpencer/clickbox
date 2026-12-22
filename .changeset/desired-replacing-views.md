---
"clickbox-cli": patch
---

`clickbox check --source desired` accepts materialized views with `REFRESH` and without `APPEND`. It failed with "No table … exists at this point", even if `schema/` had that table. `--compare` now also reports how a change reaches such a view, instead of calling the view unsupported.

Views with `REFRESH` can also come before their tables in `schema/`. This failed with "Could not load saved schema".
