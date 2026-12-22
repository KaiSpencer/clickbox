---
"clickbox-cli": patch
---

Show the row type of every query in the editor. The hover on `SELECT` and the inline type hints were missing if the query returned an enum, an IP address, `JSON`, `UInt256` or another type that parameters cannot have.
