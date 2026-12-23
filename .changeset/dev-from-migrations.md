---
"clickbox-cli": minor
---

`clickbox dev` now also works in projects without a `schema/` directory. It creates the local database from `external/` and all your migrations, then loads `seed/`. New statements at the end of your migrations run in place if they keep every row. If you edit or remove a statement that already ran, or a new one could lose or rewrite rows, Clickbox explains why and offers a reset. A new, replaced or dropped ordinary view also needs a reset.

In projects with `schema/`, a change no longer runs if you made a table or column of the same name in the local database yourself, or changed the type of a column that it modifies. Clickbox names it instead.
