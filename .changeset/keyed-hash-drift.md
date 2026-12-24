---
"clickbox-cli": patch
---

A table or view that uses `sipHash64Keyed`, `sipHash128Keyed` or `sipHash128ReferenceKeyed` no longer counts as changed on every run. Most ClickHouse versions, such as 26.3 and 26.8, show `[HIDDEN]` instead of the key, and Clickbox compared that with the key in your migration. `migrate apply` then failed after it had created the object, and refused every later migration. If anything else in the definition differs, `schema diff` still shows it.
