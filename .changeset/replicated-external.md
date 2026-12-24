---
"clickbox-cli": minor
---

Use replicated tables in `external/`. `schema pull --external` accepts them, and views can read them. Before `migrate apply` creates a materialized view in a project with replicated tables, or changes its query, it checks that every replicated table the view reads has exactly the replicas of the database. A replica outside the database would get rows that the view never sees. It also refuses a view that joins or refreshes from an external table with different rows on each server. `migrate plan` warns about new and existing views.
