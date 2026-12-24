---
"clickbox-cli": minor
---

Support `CREATE DICTIONARY` in `schema/`, and column defaults and views there that use a dictionary. `migrate generate` creates new dictionaries, and orders tables, dictionaries and views by what they use. `migrate check` compares dictionaries too, and `clickbox dev` creates them empty.

A missing file never drops a dictionary. `migrate generate`, `migrate check` and `schema push` stop and show the statement to add to `schema/`. To drop the dictionary instead, run `migrate generate` with `--drop-dictionary <name>`. Changing a dictionary still needs a migration that you write by hand.
