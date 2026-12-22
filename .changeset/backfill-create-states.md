---
"clickbox-cli": minor
---

`backfill create` now supports `AggregatingMergeTree` destinations. Views can write `SimpleAggregateFunction` columns, and the states of `count`, `sum`, `min`, `max`, `avg`, `uniq` and `uniqExact`. The generated check compares the stored states, so it finds rows that were added twice even when an average does not change.
