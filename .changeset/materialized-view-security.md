---
"clickbox-cli": minor
---

`migrate plan`, `ci` and the approval message of `apply` now say who runs a materialized view with `DEFINER` or `SQL SECURITY`, which rights that user needs, and what it means for your inserts if a view is created again without its clause. `migrate generate` and `schema push` stop if the view in `schema/` has lost its clause. `apply` stops before the first statement if your account lacks the grant for the clause, or if the server would add a clause to a view that has none. If your account cannot read `system.users`, `apply` now says so and continues, where it used to stop.

This also fixes a view without `REFRESH` that has `DEFINER = CURRENT_USER`, or `SQL SECURITY DEFINER` without a user. If an account other than `default` deployed it, `apply` failed with "Target verification failed", and `schema diff` reported the view as changed. Databases in that state are clean after the upgrade, without any other step.
