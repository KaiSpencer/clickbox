---
"clickbox-cli": patch
---

`clickbox bench` can load `.jsonl` and `.ndjson` sample data. Before, these files failed with an error about object mode. An `INSERT` in a sample data file can now also start with a comment. The first row of a `.csv` file, or of CSV or TSV rows after an `INSERT`, is loaded as data, unless the `INSERT` itself turns header detection on. Before, ClickHouse could take a row of text for a header and leave it out.
