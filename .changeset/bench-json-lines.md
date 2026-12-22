---
"clickbox-cli": patch
---

`clickbox bench` can load `.jsonl` and `.ndjson` sample data. Before, these files failed with an error about object mode. An `INSERT` in a sample data file can now also start with a comment.
