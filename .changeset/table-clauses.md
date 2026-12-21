---
"clickbox-cli": minor
---

Accept the table clauses that real MergeTree tables use in `CREATE TABLE`: codecs, comments, TTLs, indexes, projections, constraints, settings, key expressions, computed columns and defaults with expressions, on Summing, Aggregating, Collapsing and VersionedCollapsing tables too. Settings and TTLs that place data on a disk or storage policy are refused by name. `migrate generate` names the clauses it cannot change yet, `migrate plan` warns about settings the server does not know, and redundant parentheses in keys no longer appear as drift on ClickHouse 26.3.
