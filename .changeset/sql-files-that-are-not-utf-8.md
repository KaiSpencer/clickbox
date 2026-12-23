---
"clickbox-cli": patch
---

Refuse SQL files with bytes that are not UTF-8. Before, Clickbox read each of them as the character `�` and ClickHouse stored that, without a warning. The error names the file, the line and the column. Save the file as UTF-8, or write the byte as `\xFF` between quotes.

This covers migrations, `schema/`, `external/`, backfills, sample data and the queries that `check`, `explain`, `bench` and `ci` read.

If such a migration or backfill has already run, commands stop until you save the text that ran, which keeps its checksum. [Files that are not UTF-8](https://clickbox.dev/docs/migrations/#files-that-are-not-utf-8) has the command for it.
