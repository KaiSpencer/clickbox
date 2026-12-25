---
"clickbox-cli": patch
---

Fix wrong numbers from `clickbox insights --cluster` on ClickHouse 26.4, 26.5, 26.6 and 26.7. The numbers of one server were shown for every server of the cluster, without a warning, so totals, p95 and comparisons were wrong. Run the command again if you used it on one of these versions. Clickbox now also stops with an error if ClickHouse returns the numbers of one server for another one.
