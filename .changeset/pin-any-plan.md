---
"clickbox-cli": minor
---

`migrate plan` prints a token for every plan that has something to apply, not only for sensitive changes. Pass it to `migrate apply --confirm` to run exactly the plan you reviewed: `apply` refuses if the SQL or the target has changed. Plans without sensitive changes still apply without a token. With `--json`, the token is in the new `token` field, and `confirmation` is still present only when the plan needs approval.
