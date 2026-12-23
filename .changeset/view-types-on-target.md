---
"clickbox-cli": minor
---

`migrate plan` and `migrate apply` now ask the target whether a view would keep outdated types after a view that it reads is replaced. A server setting can change the types that a query returns, and the offline checks cannot see that. Both commands stop before the first statement and name the view to replace.

A view that is older than a column of its table is no longer reported as drift if its types depend on a server setting.
