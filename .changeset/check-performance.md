---
"clickbox-cli": minor
---

`clickbox check --performance` lists filters that cannot use their table's sorting key, for a whole project or in CI. These are the notes that the editor shows. They never change the exit code, and `--json` puts them in a separate `notes` field. Output without the option is unchanged.
