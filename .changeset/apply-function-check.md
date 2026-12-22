---
"clickbox-cli": patch
---

Functions that Clickbox refuses in a direct call, such as `sleep` and user-defined functions, are now refused in `* APPLY(name)` and `COLUMNS('…') APPLY(name)` too. This applies to `clickbox check`, the TypeScript mapper and the editor. Other uses of `APPLY` are unchanged.
