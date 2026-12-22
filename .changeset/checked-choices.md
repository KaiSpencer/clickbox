---
"clickbox-cli": minor
---

Check every branch that an `Enum` or `Bool` parameter chooses. ClickHouse ignores the branch of an `if`, `multiIf` or `CASE WHEN` that a parameter rules out, so a misspelled column there used to pass and fail in production. `clickbox check`, the type mapper and the editor now try each value, and name the ones that fail, as in `UNKNOWN_IDENTIFIER when sort is "oldest"`. Comparing an `Enum` parameter with a name it doesn't list is an error too.

Existing queries with `Bool` parameters can show new errors. Fix the branch that the error names, because the query fails at runtime with those values. If a query has more than 64 combinations of these values, use fewer such parameters in it or split it.

Rows also keep their exact type when `WITH` names a parameter that the selected columns don't use.
