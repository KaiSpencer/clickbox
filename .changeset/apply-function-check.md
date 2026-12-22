---
"clickbox-cli": patch
---

Functions that Clickbox refuses in a direct call, such as `sleep` and user-defined functions, are now also refused when they are called by name, as in `* APPLY(sleep)` or `arrayMap(sleep, xs)`. This applies to `clickbox check`, `clickbox explain`, the TypeScript mapper and the editor. `clickbox explain` already refused the `APPLY` form. An `Identifier` parameter can no longer supply the function, as in `arrayMap({f:Identifier}, xs)`. Columns that share a name with a refused function still work, except as the first of several arguments of these array and map functions.
