---
"clickbox-cli": patch
---

Refuse SQL files with bytes that are not UTF-8. Before, Clickbox read them as the character `�` and ClickHouse stored that, without a warning. The error names every such file, with the line and the column. Write the byte as `\xFF` between quotes, or save the file as UTF-8 if it is text in another encoding.

This covers migrations, `schema/`, `external/`, backfills, sample data and the queries that `check`, `explain`, `bench`, `ci` and `insights --suggest` read.

**If a migration or backfill with such a byte has already run, you must repair the file once after the upgrade.** Until then, the `migrate`, `schema` and `backfill` commands stop with this error, before they connect to the server. [Files that are not UTF-8](https://clickbox.dev/docs/migrations/#files-that-are-not-utf-8) has a command that saves the text that ran, which keeps the checksum. Projects without such files need to do nothing.
