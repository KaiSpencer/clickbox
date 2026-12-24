---
"clickbox-cli": minor
---

`migrate adopt` supports dictionaries. It orders them with the tables and views that use them, and names what else to select with `--table`. It refuses a dictionary with inline credentials, or with something else that Clickbox does not support, and never shows its definition.
