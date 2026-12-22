---
"clickbox-cli": minor
---

The language server notes filters that cannot use their table's sorting key, for example `WHERE lower(name) = 'x'`. The note comes from your schema alone and never contacts your server. Silence it with `-- clickbox-ignore sorting-key`, or turn notes off with `clickbox.performanceHints`. Hovering a table now shows its sorting key.
