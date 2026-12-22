---
"clickbox-cli": patch
---

`clickbox check --compare` and `clickbox ci` now compare the aggregate states that a view writes with the columns of its destination, instead of asking you to check such views by hand. They no longer report a view that writes a value of the right type to a `SimpleAggregateFunction` column, such as `count()` to `SimpleAggregateFunction(sum, UInt64)`.
