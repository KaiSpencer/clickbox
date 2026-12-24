---
"clickbox-cli": minor
---

Manage ordinary views with `DEFINER = user SQL SECURITY DEFINER`, `SQL SECURITY INVOKER` or `SQL SECURITY NONE`, also when you adopt a database. The clause decides who can read the rows behind a view, so it never changes silently. `migrate plan`, `ci` and `schema diff` name the old and the new clause. A statement that creates a view again without its clause is refused, because ClickHouse would remove the clause without an error. To remove it, write `SQL SECURITY INVOKER` once. Before the first statement, `apply` checks that the user exists and that your account has the grant for the clause.
