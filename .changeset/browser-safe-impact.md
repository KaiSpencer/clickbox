---
"clickbox": patch
"clickbox-cli": patch
---

Internal: split the application impact analysis and the engine error reasons into modules without Node-only imports, so the browser playground runs the same contract comparison, view review and migration planner as `clickbox check` and `clickbox migrate generate`. CLI behaviour is unchanged.
