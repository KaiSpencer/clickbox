---
"clickbox-cli": minor
---

Support `dictGet`, `dictGetOrDefault`, `dictGetOrNull` and `dictHas` in column defaults, views, materialized views and typed queries, for dictionaries that a migration creates. Offline checks know their types without loading the dictionary. Clickbox refuses an unknown dictionary or attribute, a name that is not in quotes, a key that is the same for every row in a statement that is not applied yet, and `DROP DICTIONARY` while a default or a view in your migrations uses it. `migrate check` and `clickbox ci` only warn about such a key. `migrate plan` warns that inserts and queries fail while the dictionary cannot load.

`schema push` can change a table that a dictionary reads, unless the change would break the dictionary.
