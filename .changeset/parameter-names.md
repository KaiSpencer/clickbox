---
"clickbox-cli": patch
---

A typed query no longer promises a row type that a parameter can change through a name from `ARRAY JOIN`, `WHERE`, the select list or a subquery. Before, only names from `WITH` counted. Such a query now has `Record<string, unknown>` rows, also if the name stands for only the parameter, as in `SELECT id FROM (SELECT {id:UInt64} AS id)` or `SELECT id FROM t ARRAY JOIN {ids:Array(UInt64)} AS id`. An alias in the outer select list, as in `SELECT {id:UInt64} AS id`, keeps its exact type. A parameter behind a scalar subquery is still not noticed.
