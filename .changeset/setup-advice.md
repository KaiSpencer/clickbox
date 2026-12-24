---
"clickbox-cli": patch
"clickbox": patch
---

Say what to do in two errors. In a project with a `tsconfig.json` that `clickbox init` has not changed yet, `migrate`, `check` and other commands now name that command. For another config file, such as `tsconfig.app.json`, they show the entry to add. With `enable_analyzer = 0` on ClickHouse 26.9 or later, which no longer accepts it, they say to remove the setting and no longer to allow it for the account. Errors of `clickbox` in your application no longer blame the account for it either.
