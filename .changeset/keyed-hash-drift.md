---
"clickbox-cli": patch
---

`migrate apply` works again for a table or view that uses `sipHash64Keyed`, `sipHash128Keyed` or `sipHash128ReferenceKeyed`. On ClickHouse 26.3, 26.8 and 26.12, `apply` failed after it had created such an object and then refused every later migration, because the server shows `[HIDDEN]` instead of the key and Clickbox took that for a change. ClickHouse 26.4 and 26.7 show the key and were not affected.

If you are stuck there, upgrade and run `migrate apply` again. The object was created correctly, so you do not need to change your migrations or the database. If anything else in the definition differs, `schema diff` still shows it.
