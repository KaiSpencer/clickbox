---
"clickbox-cli": patch
---

`migrate plan` and `migrate apply` no longer fail when another session is creating or dropping a view at that moment. If the account cannot read the definition of a view or proxy table, Clickbox now names it and asks for the `SHOW` privilege. Before, it could overlook an ordinary view.
