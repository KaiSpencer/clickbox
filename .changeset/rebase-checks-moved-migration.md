---
"clickbox-cli": patch
---

`migrate rebase` now checks the moved migration in its new place for ordinary views that would return outdated types, and refuses the rebase if it finds one.
