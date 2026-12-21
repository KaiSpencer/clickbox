---
"clickbox": patch
---

A failed `expectResult` contract now says which columns differ. The `MalformedResponse` message lists each column with the type ClickHouse returned and the type expected, and names columns that are missing or were not expected. For example: `ClickHouse result schema differs from the expected columns: text is LowCardinality(String), expected String`.
