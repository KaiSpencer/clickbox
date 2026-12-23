---
"clickbox-cli": patch
---

`clickbox migrate plan` now warns if `EXCHANGE TABLES` gives a table its first projection, because `DELETE FROM` then fails on that table by default.
